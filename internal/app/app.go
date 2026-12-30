package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/pythonsandbox"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/ratelimit"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/starlarktransform"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/idempotency"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/postgres"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpconsumer"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpcontrol"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpauthor"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/mcpconsumer"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/ops"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/webui"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Assets struct {
	WebFS, MigrationsFS, ConfigFS, AdrFS fs.FS
	Version, Commit, BuildDate           string
}

type App struct {
	Config      config.Config
	Store       store.Store
	KeyRing     *crypto.KeyRing
	Policy      *policy.Policy
	Analyzer    *sqlast.Analyzer
	Datasources *datasource.Registry
	ExecService *engine.ExecutionService
	Governance  *governance.Service
	Router      chi.Router
	Metrics     *ops.Metrics

	control       *httpcontrol.Handler
	wasmWarmupMs  int64
	schemaVersion string
	otlp          *observability.Exporter
	webhooks      *governance.WebhookDispatcher
	emailNotify   *governance.EmailNotifier
	limiter       *ratelimit.Limiter
	ledger        *idempotency.Ledger
	netGuard      *datasource.NetGuard

	retentionCancel  context.CancelFunc
	retentionDone    chan struct{}
	checkpointCancel context.CancelFunc
	checkpointDone   chan struct{}
}

func Build(ctx context.Context, cfg config.Config, assets Assets) (*App, error) {
	if err := PrepareKeys(ctx, &cfg); err != nil {
		return nil, err
	}
	cfg.Role = config.NormalizeRole(cfg.Role)
	kr, err := MetadataKeyRing(cfg)
	if err != nil {
		return nil, fmt.Errorf("init keyring: %w", err)
	}
	st, err := OpenMetadata(ctx, cfg, assets.MigrationsFS, kr)
	if err != nil {
		return nil, err
	}
	migStatus := st.MigrationStatus()
	if provider := strings.ToLower(strings.TrimSpace(cfg.KeyProvider)); provider != "" && provider != "env" && provider != "environment" {
		meta, _ := json.Marshal(map[string]any{"provider": provider, "activeKeyId": cfg.MasterKeyID, "previousKeyId": cfg.PreviousKeyID})
		audit.Record(ctx, st, audit.Event{
			EventID: ids.New("evt_", 16), ActorID: "system", Action: "keyring.loaded",
			ResourceType: "keyring", ResourceID: cfg.MasterKeyID, Summary: "External key provider loaded", MetadataJSON: string(meta),
		})
	}
	var ledger *idempotency.Ledger
	var pgPool *pgxpool.Pool
	if pg, ok := st.(*postgres.Store); ok {
		pgPool = pg.Pool()
		ledger = idempotency.NewPostgresLedger(pgPool)
	} else {
		ledger = idempotency.NewSQLiteLedger(st.DB())
	}
	closeOnErr := func(msg string, err error) (*App, error) {
		_ = ledger.Close()
		_ = st.Close()
		return nil, fmt.Errorf("%s: %w", msg, err)
	}

	if cfg.Role != config.RoleData {
		if err := bootstrapFirstAdmin(ctx, st, cfg); err != nil {
			return closeOnErr("bootstrap admin", err)
		}
	}

	var pol *policy.Policy
	if strings.TrimSpace(cfg.ApprovalPolicyFile) != "" {
		pol, err = policy.LoadFromOSFile(cfg.ApprovalPolicyFile, cfg.AdrDir, assets.AdrFS)
	} else {
		pol, err = policy.LoadFromFS(assets.ConfigFS, "approval-policy.yaml", assets.AdrFS, "embedded")
	}
	if err != nil {
		return closeOnErr("load approval policy", err)
	}
	analyzer, err := sqlast.NewAnalyzer(1024, 0)
	if err != nil {
		return closeOnErr("init sqlast analyzer", err)
	}
	warmupDur, err := analyzer.Warmup()
	if err != nil {
		return closeOnErr("warmup sqlast wasm", err)
	}

	netGuard := datasource.NewNetGuard(cfg.AllowedHosts, cfg.AllowPrivateIP)
	dsReg := datasource.NewRegistry(st, netGuard)
	if pgPool == nil {
		dsReg.SetProtectedPath(cfg.StoreDSN)
	}
	reader := executor.NewSQLReadExecutor(dsReg, analyzer)
	executors := []executor.CapabilityExecutor{
		reader,
		executor.NewSQLWriteExecutor(executor.SQLWriteOptions{Datasources: dsReg, Analyzer: analyzer, Ledger: ledger, Store: st}),
		executor.NewHTTPUpstreamExecutor(netGuard),
		executor.NewStarlarkTransformExecutor(reader, starlarktransform.NewRunner()),
	}
	switch {
	case strings.TrimSpace(cfg.PythonSidecarURL) != "":
		sidecarRunner, err := pythonsandbox.NewSidecarRunner(cfg.PythonSidecarURL, cfg.PythonSidecarToken, netGuard.NewHTTPClient(30*time.Second, 0))
		if err != nil {
			return closeOnErr("init python transform sidecar", err)
		}
		executors = append(executors, executor.NewPythonTransformExecutor(reader, sidecarRunner))
	case cfg.PythonTransformEnabled && cfg.PythonAllowLocal:
		slog.Warn("local Python transform subprocess enabled; prefer BASTION_PYTHON_SIDECAR_URL or starlark-transform in production")
		pyRunner, err := pythonsandbox.NewRunner(cfg.PythonBin)
		if err != nil {
			return closeOnErr("init python transform sandbox", err)
		}
		executors = append(executors, executor.NewPythonTransformExecutor(reader, pyRunner))
	case cfg.PythonTransformEnabled && !cfg.PythonAllowLocal:
		slog.Warn("BASTION_PYTHON_TRANSFORM_ENABLED is true without BASTION_PYTHON_SIDECAR_URL or BASTION_PYTHON_ALLOW_LOCAL=true; python-transform executor not registered")
	}
	execReg := executor.NewRegistry(executors...)
	limiter := ratelimit.NewLimiter(pgPool)
	if strings.TrimSpace(cfg.RedisURL) != "" {
		redisLimiter, err := ratelimit.NewRedisCounter(cfg.RedisURL)
		if err != nil {
			_ = dsReg.Close()
			return closeOnErr("init redis rate limiter", err)
		}
		limiter = ratelimit.NewLimiterWithCounter(redisLimiter)
	}
	execSvc := engine.NewExecutionService(st, execReg, limiter, guardrails.NewLoopBreaker(pgPool, 30*time.Second, 5), []byte(cfg.ParamHashKey))
	execSvc.SetOAuthSigningKeys([]byte(cfg.OAuthSigningKey), []byte(cfg.PreviousOAuthSigningKey))
	if strings.TrimSpace(cfg.OIDCJWKSURL) != "" {
		execSvc.SetOIDCVerifier(guardrails.NewOIDCVerifier(guardrails.OIDCConfig{
			JWKSURL:     cfg.OIDCJWKSURL,
			Issuer:      cfg.OIDCIssuer,
			Audience:    cfg.OIDCAudience,
			DeptClaim:   cfg.OIDCDeptClaim,
			RegionClaim: cfg.OIDCRegionClaim,
			HTTPClient:  netGuard.NewHTTPClient(5*time.Second, 3),
		}))
	}
	govSvc := governance.NewService(st, pol, governance.Options{InvocationRetentionDays: cfg.InvocationRetentionDays, AllowSelfApproval: cfg.AllowSelfApproval, Analyzer: analyzer})
	var whDisp *governance.WebhookDispatcher
	if cfg.Role != config.RoleData {
		whDisp = governance.NewWebhookDispatcher(st, netGuard.NewHTTPClient(5*time.Second, 0), func(rawURL string) error {
			host := governance.WebhookHost(rawURL)
			if host == "" {
				return berr.New(berr.CodeValidationFailed, "Webhook URL must use http or https scheme")
			}
			return netGuard.ValidateHost(host)
		})
		whDisp.SetBaseURL(cfg.PublicBaseURL)
	}
	emailCfg := governance.EmailConfig{
		Addr: cfg.SMTPAddr, Username: cfg.SMTPUsername, Password: cfg.SMTPPassword, From: cfg.SMTPFrom,
		To: cfg.NotifyEmails, Events: cfg.NotifyEvents, BaseURL: cfg.PublicBaseURL,
	}
	if emailCfg.Addr != "" || emailCfg.From != "" || len(emailCfg.To) > 0 {
		if err := governance.ValidateEmailConfig(emailCfg); err != nil {
			_ = whDisp.Close()
			_ = execSvc.Close()
			_ = limiter.Close()
			_ = dsReg.Close()
			return closeOnErr("email notifications", err)
		}
	}
	a := &App{
		Config: cfg, Store: st, KeyRing: kr, Policy: pol, Analyzer: analyzer, Datasources: dsReg,
		ExecService: execSvc, Governance: govSvc, Metrics: &ops.Metrics{}, wasmWarmupMs: warmupDur.Milliseconds(), schemaVersion: migStatus.LatestVersion,
		webhooks: whDisp, limiter: limiter, ledger: ledger, netGuard: netGuard,
	}
	if cfg.Role != config.RoleData {
		a.emailNotify = governance.NewEmailNotifier(st, emailCfg)
	}
	if cfg.OTLPEndpoint != "" {
		a.otlp = observability.NewExporter(cfg.OTLPEndpoint, observability.ExporterOptions{
			ServiceVersion: assets.Version, Role: cfg.Role, Headers: observability.ParseHeaders(cfg.OTLPHeaders),
		})
	}
	a.startInvocationRetention(ctx, cfg.InvocationRetentionDays)
	a.startAuditCheckpoint(ctx, cfg.AuditCheckpointFile, cfg.AuditCheckpointURL, cfg.AuditCheckpointToken)
	mcpHandler := mcpconsumer.NewHandler(execSvc)
	mcpHandler.SetTrustProxy(cfg.TrustProxy)
	mcpHandler.SetVersion(assets.Version)
	dpBaseURL := strings.TrimSpace(cfg.DataPlaneURL)
	if dpBaseURL == "" && strings.TrimSpace(cfg.ListenAddr) != "" && !strings.HasPrefix(strings.TrimSpace(cfg.ListenAddr), ":") {
		dpBaseURL = "http://" + strings.TrimSpace(cfg.ListenAddr)
	}
	if err = execSvc.Catalog().Reload(ctx); err != nil {
		_ = a.Close()
		return nil, err
	}
	mcpHandler.SetPublicURL(cfg.DataPlaneURL)
	mcpHandler.SetTrustedOrigins(text.SplitCSV(cfg.CORSOrigins))
	httpHandler := httpconsumer.NewHandler(execSvc, dpBaseURL)
	httpHandler.SetTrustProxy(cfg.TrustProxy)
	httpHandler.SetPublicAudienceURL(cfg.DataPlaneURL)
	govSvc.SetAcceptanceRunner(&inProcessAcceptanceRunner{execSvc: execSvc, mcpConsumer: mcpHandler})

	r := chi.NewRouter()
	r.Use(httpx.SecurityAndCORSMiddleware(cfg.CORSOrigins), observability.Middleware(a.otlp), httpx.AccessLogMiddleware, a.Metrics.Middleware, httpx.GzipMiddleware)
	info := ops.ReadinessInfo{Version: assets.Version, Mode: cfg.Mode, Role: cfg.Role, Dialect: st.Dialect(), WasmWarmupMs: a.wasmWarmupMs, Policy: pol, Store: migStatus, Ping: st.Ping, InvocationWriteStats: execSvc.InvocationWriteStats, DroppedInvocations: execSvc.DroppedInvocations, DroppedWebhookEvents: whDisp.DroppedEvents}
	if a.otlp != nil {
		info.SpanExport = func() (uint64, uint64) { return a.otlp.DroppedSpans(), a.otlp.FailedExports() }
	}
	info.DatasourceMetrics = func() []ops.DatasourceMetric {
		return datasourceMetrics(dsReg.CircuitSnapshots(), execSvc.DatasourceRateLimitRejections())
	}
	if pgPool != nil {
		info.PGPoolWait = func() (int64, time.Duration) {
			stats := pgPool.Stat()
			return stats.EmptyAcquireCount(), stats.EmptyAcquireWaitTime()
		}
	}
	ops.Mount(r, info, a.Metrics)

	if cfg.Role == config.RoleAll || cfg.Role == config.RoleControl {
		a.control = httpcontrol.NewHandler(st, govSvc, execSvc, dsReg, a, limiter)
		a.control.SetWebhookDispatcher(whDisp)
		a.control.SetTrustProxy(cfg.TrustProxy)
		oauthBase := strings.TrimSpace(cfg.ControlPlaneURL)
		if oauthBase == "" {
			oauthBase = strings.TrimSpace(cfg.PublicBaseURL)
		}
		a.control.SetOAuthBaseURL(oauthBase)
		if strings.TrimSpace(cfg.OIDCClientID) != "" {
			groupRoles := map[string]string{}
			if raw := strings.TrimSpace(cfg.OIDCGroupRoleMap); raw != "" {
				_ = json.Unmarshal([]byte(raw), &groupRoles)
			}
			a.control.SetOIDCLogin(httpcontrol.OIDCLoginConfig{
				ClientID: cfg.OIDCClientID, ClientSecret: cfg.OIDCClientSecret,
				AuthURL: cfg.OIDCAuthURL, TokenURL: cfg.OIDCTokenURL, RedirectURL: cfg.OIDCRedirectURL,
				Scopes: cfg.OIDCScopes, Issuer: cfg.OIDCIssuer, JWKSURL: cfg.OIDCJWKSURL,
				DeptClaim: cfg.OIDCDeptClaim, RegionClaim: cfg.OIDCRegionClaim,
				GroupClaim: cfg.OIDCGroupClaim, GroupRoles: groupRoles,
				HTTPClient: netGuard.NewHTTPClient(10*time.Second, 3),
			})
		}
		scimGroupRoles := map[string]string{}
		rawSCIMMap := strings.TrimSpace(cfg.SCIMGroupRoleMap)
		if rawSCIMMap == "" {
			rawSCIMMap = strings.TrimSpace(cfg.OIDCGroupRoleMap)
		}
		if rawSCIMMap != "" {
			if err := json.Unmarshal([]byte(rawSCIMMap), &scimGroupRoles); err != nil {
				slog.Warn("Invalid SCIM group role map JSON; ignoring", "error", err)
			}
		}
		a.control.SetSCIMConfig(httpcontrol.SCIMConfig{
			Token:      cfg.SCIMToken,
			GroupRoles: scimGroupRoles,
		})
		authorHandler := mcpauthor.NewHandler(st, govSvc, execSvc, dsReg)
		authorHandler.SetVersion(assets.Version)
		a.control.Mount(r)
		authorHandler.Mount(r)
		if cfg.Role == config.RoleControl {
			for _, p := range []string{"/mcp", "/svc", "/svc/*"} {
				r.HandleFunc(p, roleDisabled404("Data plane disabled on --role=control"))
			}
		}
		if assets.WebFS != nil {
			uiHandler, uiErr := webui.NewHandler(assets.WebFS)
			if uiErr != nil {
				_ = a.Close()
				return nil, fmt.Errorf("init webui handler: %w", uiErr)
			}
			r.Handle("/*", uiHandler)
		}
	}
	if cfg.Role == config.RoleAll || cfg.Role == config.RoleData {
		httpHandler.Mount(r)
		mcpHandler.Mount(r)
		if cfg.Role == config.RoleData {
			mountDataPlaneOAuthMetadata(r, cfg.TrustProxy, cfg.ControlPlaneURL)
		}
		if cfg.Role == config.RoleData {
			for _, p := range []string{"/auth/*", "/api/*", "/mcp-author"} {
				r.HandleFunc(p, roleDisabled404("Control plane disabled on --role=data"))
			}
		}
	}
	a.Router = r
	return a, nil
}

func (a *App) Role() string          { return a.Config.Role }
func (a *App) Mode() string          { return a.Config.Mode }
func (a *App) WasmWarmupMs() int64   { return a.wasmWarmupMs }
func (a *App) SchemaVersion() string { return a.schemaVersion }
func (a *App) DataPlaneURL() string  { return a.Config.DataPlaneURL }

// startInvocationRetention runs a daily batched purge of invocation history
// older than the configured retention window. Audit events are not touched.
func (a *App) startInvocationRetention(parent context.Context, days int) {
	if a.Store == nil || a.Config.Role == config.RoleData {
		return
	}
	ctx, cancel := context.WithCancel(parent)
	a.retentionCancel = cancel
	a.retentionDone = make(chan struct{})
	go func() {
		defer close(a.retentionDone)
		ticker := time.NewTicker(24 * time.Hour)
		defer ticker.Stop()
		for {
			if err := a.Governance.NotifyExpiringGrants(ctx, time.Now().UTC()); err != nil && ctx.Err() == nil {
				slog.Warn("Grant expiry reminders", "error", err)
			}
			if err := a.Governance.NotifyUsageAnomalies(ctx, time.Now().UTC()); err != nil && ctx.Err() == nil {
				slog.Warn("Usage anomaly evaluation", "error", err)
			}
			if days > 0 {
				purgeInvocations(ctx, a.Store, days)
			}
			// Delivery receipts and finished outbox/idempotency rows only need to outlive retries.
			pruneBefore := time.Now().UTC().AddDate(0, 0, -7)
			_, _ = a.Store.PruneWebhookDeliveries(ctx, pruneBefore)
			if _, err := a.Store.PruneWebhookOutbox(ctx, pruneBefore); err != nil && ctx.Err() == nil {
				slog.Warn("Prune webhook outbox", "error", err)
			}
			if _, err := a.Store.PruneWriteIdempotency(ctx, pruneBefore); err != nil && ctx.Err() == nil {
				slog.Warn("Prune write idempotency", "error", err)
			}
			if err := a.Store.PurgeExpiredAuthState(ctx, time.Now().UTC()); err != nil && ctx.Err() == nil {
				slog.Warn("Purge expired auth state", "error", err)
			}
			if _, err := a.Store.PruneExpiredCounterWindows(ctx, time.Now().UTC()); err != nil && ctx.Err() == nil {
				slog.Warn("Prune expired counter windows", "error", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

func purgeInvocations(ctx context.Context, st store.Store, days int) {
	before := time.Now().UTC().AddDate(0, 0, -days)
	for {
		n, err := st.PurgeInvocations(ctx, before, 500)
		if err != nil || n == 0 {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
}

// startAuditCheckpoint anchors the audit chain tip once a day. The checkpoint
// is written to an operator-provided file and/or POSTed to an external sink
// (object storage, append-only service, timestamping authority) so that later
// truncation or rewriting of the local audit table is detectable.
func (a *App) startAuditCheckpoint(parent context.Context, path, sinkURL, sinkToken string) {
	if (path == "" && sinkURL == "") || a.Store == nil || a.Config.Role == config.RoleData {
		return
	}
	var client *http.Client
	if sinkURL != "" {
		client = a.netGuard.NewHTTPClient(10*time.Second, 0)
	}
	ctx, cancel := context.WithCancel(parent)
	a.checkpointCancel = cancel
	a.checkpointDone = make(chan struct{})
	go func() {
		defer close(a.checkpointDone)
		ticker := time.NewTicker(24 * time.Hour)
		defer ticker.Stop()
		for {
			writeAuditCheckpoint(ctx, a.Store, path, sinkURL, sinkToken, client)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

func writeAuditCheckpoint(ctx context.Context, st store.Store, path, sinkURL, sinkToken string, client *http.Client) {
	events, err := st.ListAuditEvents(ctx, 1)
	if err != nil || len(events) == 0 {
		return
	}
	tip := events[0]
	cp := audit.Checkpoint{
		Version:        audit.CheckpointVersion,
		Seq:            tip.Seq,
		EventHash:      tip.EventHash,
		EventCreatedAt: tip.CreatedAt,
		ExportedAt:     time.Now().UTC(),
	}
	if path != "" {
		if err := audit.WriteCheckpoint(path, cp); err != nil {
			slog.Warn("audit checkpoint write failed", "path", path, "seq", cp.Seq, "error", err)
		}
	}
	if sinkURL != "" && client != nil {
		postAuditCheckpoint(ctx, client, sinkURL, sinkToken, cp)
	}
}

// postAuditCheckpoint pushes the signed-chain anchor to an external sink. The
// sink is expected to store it append-only; delivery failures leave the local
// checkpoint file in place and are retried on the next daily tick.
func postAuditCheckpoint(ctx context.Context, client *http.Client, sinkURL, token string, cp audit.Checkpoint) {
	body, err := json.Marshal(cp)
	if err != nil {
		slog.Warn("audit checkpoint marshal failed", "error", err)
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sinkURL, bytes.NewReader(body))
	if err != nil {
		slog.Warn("audit checkpoint request build failed", "error", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		slog.Warn("audit checkpoint delivery failed", "url", sinkURL, "seq", cp.Seq, "error", err)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		slog.Warn("audit checkpoint rejected", "url", sinkURL, "seq", cp.Seq, "status", resp.StatusCode)
	}
}

// StopStreams releases long-lived workbench requests before HTTP shutdown
// waits for active handlers. It is safe to call again during final cleanup.
func (a *App) StopStreams() {
	if a.control != nil {
		a.control.Close()
	}
}

func (a *App) Close() error {
	a.StopStreams()
	var errs []error
	if a.retentionCancel != nil {
		a.retentionCancel()
		<-a.retentionDone
	}
	if a.checkpointCancel != nil {
		a.checkpointCancel()
		<-a.checkpointDone
	}
	if a.limiter != nil {
		errs = append(errs, a.limiter.Close())
	}
	if a.webhooks != nil {
		errs = append(errs, a.webhooks.Close())
	}
	if a.emailNotify != nil {
		a.emailNotify.Close()
	}
	if a.ExecService != nil {
		errs = append(errs, a.ExecService.Close())
	}
	if a.Datasources != nil {
		errs = append(errs, a.Datasources.Close())
	}
	if a.otlp != nil {
		errs = append(errs, a.otlp.Close())
	}
	if a.ledger != nil {
		errs = append(errs, a.ledger.Close())
	}
	if a.Store != nil {
		errs = append(errs, a.Store.Close())
	}
	return errors.Join(errs...)
}

func roleDisabled404(msg string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteError(w, r, berr.New(berr.CodeNotFound, msg))
	}
}

type inProcessAcceptanceRunner struct {
	execSvc     *engine.ExecutionService
	mcpConsumer *mcpconsumer.Handler
}

func (r *inProcessAcceptanceRunner) buildReq(env string, capIR *contract.CapabilityIR, params map[string]any, fields []string, obo *store.AccountRecord, dryRun bool, ch string) (engine.ConsumeRequest, error) {
	defBytes, err := json.Marshal(contract.APIDefinition{
		API: contract.APIMeta{
			ID: capIR.APIID, Name: capIR.Name, Description: capIR.Desc, Kind: capIR.Kind, Toolset: capIR.Toolset,
			Method: capIR.Method, Path: capIR.Path, DataSource: capIR.DataSource, Pagination: capIR.Pagination, Query: capIR.Query, Agentic: capIR.Agentic, Limits: capIR.Limits, Upstream: capIR.Upstream, Python: capIR.Python, Starlark: capIR.Starlark, Cache: capIR.Cache, Workflow: capIR.Workflow, Deprecated: capIR.Deprecated, SunsetAt: capIR.SunsetAt,
		},
		SQL: capIR.SQL, Params: capIR.Params, Fields: capIR.Fields,
	})
	if err != nil {
		return engine.ConsumeRequest{}, err
	}
	cons := &store.ConsumerRecord{ID: store.AcceptanceRunnerConsumerID, Name: "Acceptance Runner", Kind: store.KindAgent, Status: store.StatusActive}
	mode := "consume"
	if dryRun {
		mode = "dry-run"
	}
	return engine.ConsumeRequest{
		ConsumerOverride: cons, BindingOverride: &store.AccessBindingRecord{ID: store.AcceptanceBindingID, ConsumerID: cons.ID, APIID: capIR.APIID, Environment: env, RateLimitPerMin: 1000, ApprovedBy: "acceptance"},
		ReleaseOverride:    &store.ReleaseRecord{APIID: capIR.APIID, ReleaseNo: 0, Environment: env, DefinitionJSON: defBytes},
		OBOAccountOverride: obo, APIID: capIR.APIID, Environment: env, Channel: ch, Params: params, RequestedFields: fields,
		IdempotencyKey: fmt.Sprintf("accept_%s_%s_%s", capIR.APIID, ch, ids.Hex(6)), Mode: mode,
	}, nil
}

func (r *inProcessAcceptanceRunner) InvokeHTTP(ctx context.Context, env string, capIR *contract.CapabilityIR, params map[string]any, fields []string, obo *store.AccountRecord, dryRun bool) (int, map[string]any, error) {
	req, err := r.buildReq(env, capIR, params, fields, obo, dryRun, store.ChannelHTTP)
	if err != nil {
		return 500, nil, err
	}
	resp, execErr := r.execSvc.ExecuteConsume(ctx, req)
	if execErr != nil {
		if be, ok := berr.AsBastionError(execErr); ok {
			return be.HTTPStatus, map[string]any{"error": be}, nil
		}
		return 500, nil, execErr
	}
	b, _ := json.Marshal(resp)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return http.StatusOK, out, nil
}

func (r *inProcessAcceptanceRunner) InvokeMCP(ctx context.Context, env string, capIR *contract.CapabilityIR, params map[string]any, fields []string, obo *store.AccountRecord, dryRun bool) (bool, map[string]any, error) {
	req, err := r.buildReq(env, capIR, params, fields, obo, dryRun, store.ChannelMCP)
	if err != nil {
		return true, nil, err
	}
	return r.mcpConsumer.InvokeToolForAcceptance(ctx, req)
}
