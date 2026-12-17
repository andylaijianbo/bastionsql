package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/config"
	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/engine/pythonsandbox"
	"github.com/bastionsql/bastionsql/internal/engine/ratelimit"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/governance/policy"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/observability"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/idempotency"
	"github.com/bastionsql/bastionsql/internal/store/postgres"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/bastionsql/bastionsql/internal/surface/httpconsumer"
	"github.com/bastionsql/bastionsql/internal/surface/httpcontrol"
	"github.com/bastionsql/bastionsql/internal/surface/httpx"
	"github.com/bastionsql/bastionsql/internal/surface/mcpauthor"
	"github.com/bastionsql/bastionsql/internal/surface/mcpconsumer"
	"github.com/bastionsql/bastionsql/internal/surface/ops"
	"github.com/bastionsql/bastionsql/internal/surface/webui"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Assets struct {
	WebFS, MigrationsFS, ConfigFS, AdrFS fs.FS
	Version, Commit, BuildDate           string
}

type App struct {
	Config       config.Config
	Store        store.Store
	KeyRing      *crypto.KeyRing
	Policy       *policy.Policy
	Analyzer     *sqlast.Analyzer
	Datasources  *datasource.Registry
	ExecService  *engine.ExecutionService
	Governance   *governance.Service
	HTTPControl  *httpcontrol.Handler
	MCPAuthor    *mcpauthor.Handler
	HTTPConsumer *httpconsumer.Handler
	MCPConsumer  *mcpconsumer.Handler
	Router       chi.Router
	Metrics      *ops.Metrics

	wasmWarmupMs  int64
	schemaVersion string
	otlp          *observability.Exporter
	webhooks      *governance.WebhookDispatcher
	limiter       *ratelimit.Limiter
	netGuard      *datasource.NetGuard

	retentionCancel  context.CancelFunc
	retentionDone    chan struct{}
	checkpointCancel context.CancelFunc
	checkpointDone   chan struct{}
}

func Build(ctx context.Context, cfg config.Config, assets Assets) (*App, error) {
	if err := cfg.EnsureEphemeralKeys(); err != nil {
		return nil, err
	}
	cfg.Role = config.NormalizeRole(cfg.Role)
	kr, err := crypto.NewKeyRing(cfg.MasterKeyID, []byte(cfg.MasterKey))
	if err != nil {
		return nil, fmt.Errorf("init keyring: %w", err)
	}
	if cfg.PreviousMasterKey != "" && cfg.PreviousKeyID != "" {
		_ = kr.AddKey(cfg.PreviousKeyID, []byte(cfg.PreviousMasterKey))
	}

	var st store.Store
	var ledger *idempotency.Ledger
	var pgPool *pgxpool.Pool
	var migStatus store.MigrationStatus
	if d := strings.ToLower(cfg.StoreDialect); d == "postgres" || d == "postgresql" {
		pgStore, err := postgres.NewStore(ctx, postgres.Options{ConnURL: cfg.PGURL, Schema: cfg.PGSchema, MigrationsFS: assets.MigrationsFS, KeyRing: kr, HMACKey: []byte(cfg.AuditHMACKey)})
		if err != nil {
			return nil, err
		}
		st, pgPool, ledger = pgStore, pgStore.Pool(), idempotency.NewPostgresLedger(pgStore.Pool())
		migStatus = pgStore.MigrationStatus()
	} else {
		sqStore, err := sqlite.NewStore(ctx, cfg.StoreDSN, assets.MigrationsFS, kr, []byte(cfg.AuditHMACKey))
		if err != nil {
			return nil, err
		}
		st, ledger = sqStore, idempotency.NewSQLiteLedger(sqStore.DB())
		migStatus = sqStore.MigrationStatus()
	}
	closeOnErr := func(msg string, err error) (*App, error) { _ = st.Close(); return nil, fmt.Errorf("%s: %w", msg, err) }

	if err := bootstrapFirstAdmin(ctx, st, cfg); err != nil {
		return closeOnErr("bootstrap admin", err)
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
	if !strings.EqualFold(cfg.StoreDialect, "postgres") && !strings.EqualFold(cfg.StoreDialect, "postgresql") {
		dsReg.SetProtectedPath(cfg.StoreDSN)
	}
	ticketVerifier := func(ctx context.Context, ticketID, apiID, env string, estRows int) (int, error) {
		t, err := st.GetWriteTicket(ctx, ticketID)
		if err != nil {
			return 0, err
		}
		if t == nil {
			return 0, berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Write ticket %q not found", ticketID))
		}
		if t.APIID != apiID || t.Environment != env || t.ConsumedAt != nil || (t.ExpiresAt != nil && t.ExpiresAt.Before(time.Now().UTC())) {
			return 0, berr.New(berr.CodeForbidden, "Write ticket invalid, expired, or consumed")
		}
		if strings.TrimSpace(t.ApprovedBy) == "" {
			return 0, berr.New(berr.CodeWriteApprovalRequired, "Write ticket has not been approved by a reviewer")
		}
		if estRows > t.MaxEstimatedRows {
			return 0, berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Estimated rows (%d) exceed ticket limit (%d)", estRows, t.MaxEstimatedRows))
		}
		if err := st.ConsumeWriteTicket(ctx, ticketID); err != nil {
			return 0, err
		}
		return t.MaxEstimatedRows, nil
	}

	executors := []executor.CapabilityExecutor{
		executor.NewSQLReadExecutor(dsReg, analyzer),
		executor.NewSQLWriteExecutor(executor.SQLWriteOptions{Datasources: dsReg, Analyzer: analyzer, Ledger: ledger, Store: st, VerifyTicket: ticketVerifier}),
		executor.NewHTTPUpstreamExecutor(netGuard),
	}
	if cfg.PythonTransformEnabled {
		pyRunner, err := pythonsandbox.NewRunner(cfg.PythonBin)
		if err != nil {
			return nil, fmt.Errorf("init python transform sandbox: %w", err)
		}
		executors = append(executors, executor.NewPythonTransformExecutor(dsReg, analyzer, pyRunner))
	}
	execReg := executor.NewRegistry(executors...)
	limiter := ratelimit.NewLimiter(pgPool)
	if strings.TrimSpace(cfg.RedisURL) != "" {
		redisLimiter, err := ratelimit.NewRedisCounter(cfg.RedisURL)
		if err != nil {
			return nil, fmt.Errorf("init redis rate limiter: %w", err)
		}
		limiter = ratelimit.NewLimiterWithCounter(redisLimiter)
	}
	execSvc := engine.NewExecutionService(st, execReg, limiter, guardrails.NewLoopBreaker(pgPool, 30*time.Second, 5), []byte(cfg.ParamHashKey))
	if strings.TrimSpace(cfg.OIDCJWKSURL) != "" {
		oidcClient := &http.Client{
			Transport: &http.Transport{DialContext: netGuard.DialContext},
			Timeout:   5 * time.Second,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 3 {
					return errors.New("too many OIDC JWKS redirects")
				}
				if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
					return berr.New(berr.CodeForbidden, "Unsupported redirect scheme")
				}
				if err := netGuard.ValidateHost(req.URL.Hostname()); err != nil {
					return err
				}
				if len(via) > 0 && !strings.EqualFold(req.URL.Host, via[0].URL.Host) {
					req.Header.Del("Authorization")
				}
				return nil
			},
		}
		execSvc.SetOIDCVerifier(guardrails.NewOIDCVerifier(guardrails.OIDCConfig{
			JWKSURL:     cfg.OIDCJWKSURL,
			Issuer:      cfg.OIDCIssuer,
			Audience:    cfg.OIDCAudience,
			DeptClaim:   cfg.OIDCDeptClaim,
			RegionClaim: cfg.OIDCRegionClaim,
			HTTPClient:  oidcClient,
		}))
	}
	govSvc := governance.NewService(st, pol, governance.Options{InvocationRetentionDays: cfg.InvocationRetentionDays, AllowSelfApproval: cfg.AllowSelfApproval, EditLockTTL: 5 * time.Minute, Analyzer: analyzer})
	whClient := &http.Client{
		Transport:     &http.Transport{DialContext: netGuard.DialContext},
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	whDisp := governance.NewWebhookDispatcher(st, whClient, func(rawURL string) error {
		u, err := url.Parse(strings.TrimSpace(rawURL))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
			return berr.New(berr.CodeValidationFailed, "Webhook URL must use http or https scheme")
		}
		return netGuard.ValidateHost(u.Hostname())
	})
	a := &App{
		Config: cfg, Store: st, KeyRing: kr, Policy: pol, Analyzer: analyzer, Datasources: dsReg,
		ExecService: execSvc, Governance: govSvc, Metrics: &ops.Metrics{}, wasmWarmupMs: warmupDur.Milliseconds(), schemaVersion: migStatus.LatestVersion,
		webhooks: whDisp, limiter: limiter, netGuard: netGuard,
	}
	if cfg.OTLPEndpoint != "" {
		a.otlp = observability.NewExporter(cfg.OTLPEndpoint)
	}
	a.startInvocationRetention(ctx, cfg.InvocationRetentionDays)
	a.startAuditCheckpoint(ctx, cfg.AuditCheckpointFile, cfg.AuditCheckpointURL, cfg.AuditCheckpointToken)
	a.HTTPControl = httpcontrol.NewHandler(st, govSvc, execSvc, dsReg, a, limiter)
	a.HTTPControl.SetWebhookDispatcher(whDisp)
	a.HTTPControl.SetTrustProxy(cfg.TrustProxy)
	a.MCPAuthor = mcpauthor.NewHandler(st, govSvc, execSvc, dsReg)
	a.MCPConsumer = mcpconsumer.NewHandler(st, execSvc)
	a.MCPConsumer.SetTrustProxy(cfg.TrustProxy)
	dpBaseURL := strings.TrimSpace(cfg.DataPlaneURL)
	if dpBaseURL == "" && strings.TrimSpace(cfg.ListenAddr) != "" && !strings.HasPrefix(strings.TrimSpace(cfg.ListenAddr), ":") {
		dpBaseURL = "http://" + strings.TrimSpace(cfg.ListenAddr)
	}
	if a.HTTPConsumer, err = httpconsumer.NewHandler(ctx, st, execSvc, dpBaseURL); err != nil {
		_ = a.Close()
		return nil, err
	}
	a.HTTPConsumer.SetTrustProxy(cfg.TrustProxy)
	govSvc.SetAcceptanceRunner(&inProcessAcceptanceRunner{execSvc: execSvc, mcpConsumer: a.MCPConsumer})

	r := chi.NewRouter()
	r.Use(httpx.SecurityAndCORSMiddleware(cfg.CORSOrigins), observability.Middleware(a.otlp), httpx.AccessLogMiddleware, a.Metrics.Middleware, httpx.GzipMiddleware)
	var pingFn func(context.Context) error
	if p, ok := st.(interface{ Ping(context.Context) error }); ok {
		pingFn = p.Ping
	}
	info := ops.ReadinessInfo{Version: assets.Version, Mode: cfg.Mode, Role: cfg.Role, Dialect: st.Dialect(), WasmWarmupMs: a.wasmWarmupMs, Policy: pol, Store: migStatus, Ping: pingFn, InvocationWriteStats: execSvc.InvocationWriteStats, DroppedInvocations: execSvc.DroppedInvocations}
	if pg, ok := st.(*postgres.Store); ok {
		info.PGPoolWait = func() (int64, time.Duration) {
			stats := pg.Pool().Stat()
			return stats.EmptyAcquireCount(), stats.EmptyAcquireWaitTime()
		}
	}
	ops.Mount(r, info, a.Metrics)

	if cfg.Role == config.RoleAll || cfg.Role == config.RoleControl {
		a.HTTPControl.Mount(r)
		a.MCPAuthor.Mount(r)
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
		a.HTTPConsumer.Mount(r)
		a.MCPConsumer.Mount(r)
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
			if days > 0 {
				purgeInvocations(ctx, a.Store, days)
			}
			// Delivery receipts only need to outlive webhook retries.
			_, _ = a.Store.PruneWebhookDeliveries(ctx, time.Now().UTC().AddDate(0, 0, -7))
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
		client = &http.Client{
			Transport:     &http.Transport{DialContext: a.netGuard.DialContext},
			Timeout:       10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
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
		_ = audit.WriteCheckpoint(path, cp)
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
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sinkURL, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	_ = resp.Body.Close()
}

func (a *App) Close() error {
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
	if a.ExecService != nil {
		errs = append(errs, a.ExecService.Close())
	}
	if a.Datasources != nil {
		errs = append(errs, a.Datasources.Close())
	}
	if a.otlp != nil {
		errs = append(errs, a.otlp.Close())
	}
	if a.Store != nil {
		errs = append(errs, a.Store.Close())
	}
	return errors.Join(errs...)
}

func roleDisabled404(msg string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusNotFound, map[string]any{"error": map[string]string{"code": berr.CodeNotFound, "message": msg}})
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
			Method: capIR.Method, Path: capIR.Path, DataSource: capIR.DataSource, Pagination: capIR.Pagination, Agentic: capIR.Agentic, Limits: capIR.Limits, Upstream: capIR.Upstream, Python: capIR.Python, Cache: capIR.Cache, Workflow: capIR.Workflow, Deprecated: capIR.Deprecated, SunsetAt: capIR.SunsetAt,
		},
		SQL: capIR.SQL, Params: capIR.Params, Fields: capIR.Fields,
	})
	if err != nil {
		return engine.ConsumeRequest{}, err
	}
	cons := &store.ConsumerRecord{ID: store.AcceptanceRunnerConsumerID, Name: "Acceptance Runner", Kind: "agent", Status: "active"}
	mode := map[bool]string{true: "dry-run", false: "consume"}[dryRun]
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
