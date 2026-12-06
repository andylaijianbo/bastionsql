package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/config"
	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/engine/ratelimit"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/governance/policy"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/observability"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/crypto"
	"github.com/bastionsql/bastionsql/internal/store/idempotency"
	"github.com/bastionsql/bastionsql/internal/store/postgres"
	"github.com/bastionsql/bastionsql/internal/store/sqlite"
	"github.com/bastionsql/bastionsql/internal/surface/httpconsumer"
	"github.com/bastionsql/bastionsql/internal/surface/httpcontrol"
	"github.com/bastionsql/bastionsql/internal/surface/mcpauthor"
	"github.com/bastionsql/bastionsql/internal/surface/mcpconsumer"
	"github.com/bastionsql/bastionsql/internal/surface/ops"
	"github.com/bastionsql/bastionsql/internal/surface/webui"
	"github.com/go-chi/chi/v5"
)

// Assets holds the embedded filesystems needed by App.
type Assets struct {
	WebFS        fs.FS
	MigrationsFS fs.FS
	ConfigFS     fs.FS
	AdrFS        fs.FS
}

// App is the wired BastionSQL runtime holding Storage, Engines, Governance, and HTTP/MCP surfaces.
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
	sqlDB         interface{ Close() error }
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
	var migStatus sqlite.MigrationStatus

	switch strings.ToLower(cfg.StoreDialect) {
	case "postgres", "postgresql":
		pgStore, err := postgres.NewStore(ctx, postgres.Options{
			ConnURL:      cfg.PGURL,
			Schema:       cfg.PGSchema,
			MigrationsFS: assets.MigrationsFS,
			KeyRing:      kr,
			HMACKey:      []byte(cfg.AuditHMACKey),
		})
		if err != nil {
			return nil, err
		}
		st = pgStore
		ledger = idempotency.NewPostgresLedger(pgStore.Pool())
		migStatus = sqlite.MigrationStatus{Dialect: "postgresql", MigrationsApplied: 3, LatestVersion: "0003_runtime_tables.sql"}
	default:
		sqStore, err := sqlite.NewStore(ctx, cfg.StoreDSN, assets.MigrationsFS, kr, []byte(cfg.AuditHMACKey))
		if err != nil {
			return nil, err
		}
		st = sqStore
		ledger = idempotency.NewSQLiteLedger(sqStore.DB())
		migStatus, _ = sqlite.Migrate(ctx, sqStore.DB(), assets.MigrationsFS)
	}

	var pol *policy.Policy
	if strings.TrimSpace(cfg.ApprovalPolicyFile) != "" {
		pol, err = policy.LoadFromOSFile(cfg.ApprovalPolicyFile, cfg.AdrDir, assets.AdrFS)
	} else {
		pol, err = policy.LoadFromFS(assets.ConfigFS, "approval-policy.yaml", assets.AdrFS, "embedded")
	}
	if err != nil {
		_ = st.Close()
		return nil, fmt.Errorf("load approval policy: %w", err)
	}

	analyzer, err := sqlast.NewAnalyzer(1024, 0)
	if err != nil {
		_ = st.Close()
		return nil, fmt.Errorf("init sqlast analyzer: %w", err)
	}
	warmupDur, err := analyzer.Warmup()
	if err != nil {
		_ = st.Close()
		return nil, fmt.Errorf("warmup sqlast wasm: %w", err)
	}

	netGuard := datasource.NewNetGuard(nil, cfg.AllowPrivateIP)
	dsRegistry := datasource.NewRegistry(st, netGuard)

	ticketVerifier := func(ctx context.Context, ticketID, apiID, env string, estimatedRows int) error {
		t, err := st.GetWriteTicket(ctx, ticketID)
		if err != nil {
			return err
		}
		if t == nil {
			return berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Write ticket %q not found", ticketID))
		}
		if t.APIID != apiID || t.Environment != env {
			return berr.New(berr.CodeForbidden, "Write ticket scope does not match API or environment")
		}
		if t.ConsumedAt != nil {
			return berr.New(berr.CodeForbidden, "Write ticket already consumed")
		}
		if t.ExpiresAt != nil && t.ExpiresAt.Before(time.Now().UTC()) {
			return berr.New(berr.CodeForbidden, "Write ticket expired")
		}
		if estimatedRows > t.MaxEstimatedRows {
			return berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Estimated rows (%d) exceed ticket limit (%d)", estimatedRows, t.MaxEstimatedRows))
		}
		return st.ConsumeWriteTicket(ctx, ticketID)
	}

	readExec := executor.NewSQLReadExecutor(dsRegistry, analyzer)
	writeExec := executor.NewSQLWriteExecutor(executor.SQLWriteOptions{
		Datasources:  dsRegistry,
		Analyzer:     analyzer,
		Ledger:       ledger,
		Store:        st,
		VerifyTicket: ticketVerifier,
	})
	httpExec := executor.NewHTTPUpstreamExecutor(netGuard)
	execReg := executor.NewRegistry(readExec, writeExec, httpExec)

	limiter := ratelimit.NewLimiter(nil)
	loopBreaker := guardrails.NewLoopBreaker(nil, 30*time.Second, 5)
	execSvc := engine.NewExecutionService(st, execReg, limiter, loopBreaker, []byte(cfg.ParamHashKey))

	govSvc := governance.NewService(st, pol, governance.Options{
		AllowSelfApproval: cfg.AllowSelfApproval,
		EditLockTTL:       5 * time.Minute,
	})

	a := &App{
		Config:        cfg,
		Store:         st,
		KeyRing:       kr,
		Policy:        pol,
		Analyzer:      analyzer,
		Datasources:   dsRegistry,
		ExecService:   execSvc,
		Governance:    govSvc,
		Metrics:       &ops.Metrics{},
		wasmWarmupMs:  warmupDur.Milliseconds(),
		schemaVersion: migStatus.LatestVersion,
	}

	if cfg.OTLPEndpoint != "" {
		a.otlp = observability.NewExporter(cfg.OTLPEndpoint, nil)
	}

	a.HTTPControl = httpcontrol.NewHandler(st, govSvc, execSvc, dsRegistry, a)
	a.MCPAuthor = mcpauthor.NewHandler(st, govSvc, execSvc, dsRegistry)
	a.MCPConsumer = mcpconsumer.NewHandler(st, execSvc)
	a.HTTPConsumer, err = httpconsumer.NewHandler(ctx, st, execSvc, "http://"+cfg.ListenAddr)
	if err != nil {
		_ = a.Close()
		return nil, err
	}

	// Wire decoupled HTTP+MCP dual-channel acceptance runner inside composition root.
	govSvc.SetAcceptanceRunner(&inProcessAcceptanceRunner{
		execSvc:     execSvc,
		mcpConsumer: a.MCPConsumer,
	})

	r := chi.NewRouter()
	r.Use(a.Metrics.Middleware)
	ops.Mount(r, ops.ReadinessInfo{
		Mode:         cfg.Mode,
		Role:         cfg.Role,
		Dialect:      st.Dialect(),
		WasmWarmupMs: a.wasmWarmupMs,
		Policy:       pol,
		Store:        migStatus,
	}, a.Metrics)

	if cfg.Role == config.RoleAll || cfg.Role == config.RoleControl {
		a.HTTPControl.Mount(r)
		a.MCPAuthor.Mount(r)
		if cfg.Role == config.RoleControl {
			// Explicitly reject Data Plane paths instead of letting WebUI SPA fallback serve 200 HTML.
			r.HandleFunc("/mcp", roleDisabled404("Data plane (/mcp) disabled on --role=control"))
			r.HandleFunc("/svc", roleDisabled404("Data plane (/svc) disabled on --role=control"))
			r.HandleFunc("/svc/*", roleDisabled404("Data plane (/svc/*) disabled on --role=control"))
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
			r.HandleFunc("/auth/*", roleDisabled404("Control plane (/auth/*) disabled on --role=data"))
			r.HandleFunc("/api/*", roleDisabled404("Control plane (/api/*) disabled on --role=data"))
			r.HandleFunc("/mcp-author", roleDisabled404("Control plane (/mcp-author) disabled on --role=data"))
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

func (a *App) Close() error {
	var errs []error
	if a.Datasources != nil {
		errs = append(errs, a.Datasources.Close())
	}
	if a.Store != nil {
		errs = append(errs, a.Store.Close())
	}
	if a.sqlDB != nil {
		errs = append(errs, a.sqlDB.Close())
	}
	return errors.Join(errs...)
}

func roleDisabled404(msg string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]string{
				"code":    berr.CodeNotFound,
				"message": msg,
			},
		})
	}
}

type inProcessAcceptanceRunner struct {
	execSvc     *engine.ExecutionService
	mcpConsumer *mcpconsumer.Handler
}

func (r *inProcessAcceptanceRunner) buildOverrides(env string, capIR *contract.CapabilityIR) (*store.ConsumerRecord, *store.AccessBindingRecord, *store.ReleaseRecord, error) {
	def := contract.APIDefinition{
		API: contract.APIMeta{
			ID:          capIR.APIID,
			Name:        capIR.Name,
			Description: capIR.Desc,
			Kind:        capIR.Kind,
			Toolset:     capIR.Toolset,
			Method:      capIR.Method,
			Path:        capIR.Path,
			DataSource:  capIR.DataSource,
			Pagination:  capIR.Pagination,
			Agentic:     capIR.Agentic,
			Limits:      capIR.Limits,
		},
		SQL:    capIR.SQL,
		Params: capIR.Params,
		Fields: capIR.Fields,
	}
	defBytes, err := json.Marshal(def)
	if err != nil {
		return nil, nil, nil, err
	}
	cons := &store.ConsumerRecord{ID: "acceptance-runner", Name: "Acceptance Runner", Kind: "agent", Status: "active"}
	binding := &store.AccessBindingRecord{
		ID:              "acceptance-binding",
		ConsumerID:      cons.ID,
		APIID:           capIR.APIID,
		Environment:     env,
		RateLimitPerMin: 1000,
		ApprovedBy:      "acceptance",
	}
	rel := &store.ReleaseRecord{
		APIID:          capIR.APIID,
		ReleaseNo:      0,
		Environment:    env,
		DefinitionJSON: defBytes,
	}
	return cons, binding, rel, nil
}

func (r *inProcessAcceptanceRunner) InvokeHTTP(
	ctx context.Context,
	env string,
	capIR *contract.CapabilityIR,
	params map[string]any,
	fields []string,
	oboUser *store.AccountRecord,
	dryRun bool,
) (int, map[string]any, error) {
	cons, binding, rel, err := r.buildOverrides(env, capIR)
	if err != nil {
		return 500, nil, err
	}
	mode := "consume"
	if dryRun {
		mode = "dry-run"
	}
	resp, execErr := r.execSvc.ExecuteConsume(ctx, engine.ConsumeRequest{
		ConsumerOverride:   cons,
		BindingOverride:    binding,
		ReleaseOverride:    rel,
		OBOAccountOverride: oboUser,
		APIID:              capIR.APIID,
		Environment:        env,
		Channel:            "http",
		Params:             params,
		RequestedFields:    fields,
		IdempotencyKey:     acceptanceIdemKey(capIR.APIID, "http"),
		Mode:               mode,
	})
	if execErr != nil {
		if be, ok := berr.AsBastionError(execErr); ok {
			// For OBO-required endpoints when runner invokes without an explicit bearer token,
			// we treat structured OBO gate enforcement or delegate appropriately.
			return be.HTTPStatus, map[string]any{"error": be}, nil
		}
		return 500, nil, execErr
	}
	b, _ := json.Marshal(resp)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return http.StatusOK, out, nil
}

func (r *inProcessAcceptanceRunner) InvokeMCP(
	ctx context.Context,
	env string,
	capIR *contract.CapabilityIR,
	params map[string]any,
	fields []string,
	oboUser *store.AccountRecord,
	dryRun bool,
) (bool, map[string]any, error) {
	cons, binding, rel, err := r.buildOverrides(env, capIR)
	if err != nil {
		return true, nil, err
	}
	mode := "consume"
	if dryRun {
		mode = "dry-run"
	}
	return r.mcpConsumer.InvokeToolForAcceptance(ctx, engine.ConsumeRequest{
		ConsumerOverride:   cons,
		BindingOverride:    binding,
		ReleaseOverride:    rel,
		OBOAccountOverride: oboUser,
		APIID:              capIR.APIID,
		Environment:        env,
		Params:             params,
		RequestedFields:    fields,
		IdempotencyKey:     acceptanceIdemKey(capIR.APIID, "mcp"),
		Mode:               mode,
	})
}

func acceptanceIdemKey(apiID, channel string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("accept_%s_%s_%s", apiID, channel, hex.EncodeToString(b[:]))
}
