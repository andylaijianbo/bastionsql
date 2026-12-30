package engine

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/ratelimit"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/allowlist"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/v2/internal/observability"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type ConsumeRequest struct {
	ExpectedRelease, ExpectedConsumer                  string
	CredentialToken, APIID, Environment, Channel, Mode string
	ConsumerOverride                                   *store.ConsumerRecord
	BindingOverride                                    *store.AccessBindingRecord
	ReleaseOverride                                    *store.ReleaseRecord
	CompiledRouteOverride                              *CompiledRoute
	OBOAccountOverride                                 *store.AccountRecord
	Params                                             map[string]any
	Scopes                                             []string
	RequestedFields                                    []string
	DelegatedUserToken, IdempotencyKey                 string
	ApprovalTicketID, AgentSessionID, Cursor           string
	ClientIP                                           string
	PageSize, MaxResponseBytes                         int
}

type DebugRequest struct {
	ActorID, APIID, Environment string
	Params                      map[string]any
	RequestedFields             []string
	MaxRows, TimeoutMs          int
	DefinitionOverride          *contract.APIDefinition
}

type ConsumeResponse struct {
	Data        []map[string]any     `json:"data"`
	RawData     json.RawMessage      `json:"-"`
	ETag        string               `json:"-"`
	Meta        ResponseMeta         `json:"meta"`
	RateLimit   *ratelimit.QuotaInfo `json:"-"`
	CacheStatus string               `json:"-"`
	CacheAgeSec int                  `json:"-"`
	CacheTTLSec int                  `json:"-"`
	Deprecated  bool                 `json:"-"`
	SunsetAt    string               `json:"-"`
}

func (r ConsumeResponse) MarshalJSON() ([]byte, error) {
	if len(r.RawData) == 0 {
		return json.Marshal(struct {
			Data []map[string]any `json:"data"`
			Meta ResponseMeta     `json:"meta"`
		}{r.Data, r.Meta})
	}
	metaBytes, err := json.Marshal(r.Meta)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	buf.Grow(len(r.RawData) + len(metaBytes) + 20)
	buf.WriteString(`{"data":`)
	buf.Write(r.RawData)
	buf.WriteString(`,"meta":`)
	buf.Write(metaBytes)
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

type ResponseMeta struct {
	ConsumerID      string         `json:"consumerId,omitempty"`
	DelegatedUserID string         `json:"delegatedUserId,omitempty"`
	API             string         `json:"api"`
	Release         int            `json:"release"`
	Environment     string         `json:"environment"`
	RowCount        int            `json:"rowCount"`
	Truncated       bool           `json:"truncated"`
	OmittedFields   []string       `json:"omittedFields,omitempty"`
	ReturnedFields  []string       `json:"returnedFields,omitempty"`
	NextCursor      string         `json:"nextCursor,omitempty"`
	ByteLength      int            `json:"byteLength"`
	TraceID         string         `json:"traceId"`
	Metadata        map[string]any `json:"metadata,omitempty"`
}

type ExecutionService struct {
	store           store.Store
	catalog         *CompiledCatalog
	executors       *executor.Registry
	rateLimiter     *ratelimit.Limiter
	loopBreaker     *guardrails.LoopBreaker
	oidc            *guardrails.OIDCVerifier
	paramKey        []byte
	oauthSignKey    []byte
	oauthVerifyKeys [][]byte
	invCh           chan store.InvocationRecord
	flushReq        chan chan struct{}
	stopCh          chan struct{}
	stopOnce        sync.Once
	closed          atomic.Bool
	droppedInvs     atomic.Uint64
	workerWG        sync.WaitGroup
	writeFailures   atomic.Uint64
	retriedInvs     atomic.Uint64
	lostInvs        atomic.Uint64
	gapMu           sync.Mutex
	pendingGaps     map[string]invocationGap
	gapErr          error
	alertMu         sync.Mutex
	rateAlerts      map[string]int64
	dsRateLimited   sync.Map // datasource ID -> *atomic.Uint64
}

func NewExecutionService(st store.Store, executors *executor.Registry, limiter *ratelimit.Limiter, loopBreaker *guardrails.LoopBreaker, paramHashKey []byte) *ExecutionService {
	if limiter == nil {
		limiter = ratelimit.NewLimiter(nil)
	}
	if loopBreaker == nil {
		loopBreaker = guardrails.NewLoopBreaker(nil, 30*time.Second, 5)
	}
	if len(paramHashKey) == 0 {
		paramHashKey = []byte("bastionsql-default-param-hash-key")
	}
	svc := &ExecutionService{
		store: st, catalog: newCompiledCatalog(st), executors: executors, rateLimiter: limiter, loopBreaker: loopBreaker,
		paramKey: append([]byte(nil), paramHashKey...), invCh: make(chan store.InvocationRecord, 4096), flushReq: make(chan chan struct{}),
		stopCh: make(chan struct{}),
	}
	// OAuth access tokens use a dedicated signing subkey domain-separated from
	// paramKey (keyset cursors and parameter hashing). app.Build replaces it with
	// the master-key-derived subkey; this default keeps directly constructed
	// test services interoperable.
	svc.oauthSignKey = deriveOAuthSigningSubkey(paramHashKey)
	svc.oauthVerifyKeys = [][]byte{svc.oauthSignKey}
	if st != nil {
		svc.workerWG.Add(1)
		go svc.runInvocationFlusher()
	}
	return svc
}

func (s *ExecutionService) SetOIDCVerifier(v *guardrails.OIDCVerifier) { s.oidc = v }

func (s *ExecutionService) Catalog() *CompiledCatalog { return s.catalog }

func (s *ExecutionService) AuthenticateConsumer(ctx context.Context, bearerToken string) (*store.ConsumerRecord, error) {
	tok := strings.TrimSpace(bearerToken)
	if tok == "" {
		return nil, berr.New(berr.CodeUnauthenticated, "Missing consumer credential")
	}
	if authn.IsOAuthToken(tok) {
		cons, _, err := s.AuthenticateConsumerWithScopes(ctx, tok)
		return cons, err
	}
	if !authn.IsConsumerToken(tok) {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid consumer credential prefix; expected bsql_c_*")
	}
	cc, err := s.catalog.authenticateConsumerCached(ctx, authn.HashToken(tok))
	if err != nil {
		return nil, berr.Internal(berr.CodeExecutionFailed, "Authenticate consumer", err)
	}
	if cc.Consumer == nil {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid, expired, or revoked consumer credential")
	}
	return cc.Consumer, nil
}

// AuthorizeConsumer checks credentials and network access before discovery or MCP dispatch.
// HTTP invocation defers the network check until execution so denials are audited.
func (s *ExecutionService) AuthorizeConsumer(ctx context.Context, token, clientIP string) (*store.ConsumerRecord, error) {
	cons, err := s.resolveConsumerAndCheckCIDR(ctx, ConsumeRequest{CredentialToken: token, ClientIP: clientIP})
	if err != nil {
		return nil, err
	}
	return cons, nil
}

func (s *ExecutionService) ExecuteConsume(ctx context.Context, req ConsumeRequest) (ConsumeResponse, error) {
	started, traceID := time.Now(), observability.FromContext(ctx).TraceID
	env, channel := environment.Default(req.Environment), text.FirstNonEmpty(req.Channel, store.ChannelHTTP)
	smoke := req.Mode == "smoke"
	if smoke {
		channel = store.SmokeChannel(channel)
	}

	consumer, err := s.resolveConsumerAndCheckCIDR(ctx, req)
	if err != nil {
		if be, ok := berr.AsBastionError(err); ok && be.Code == berr.CodeForbidden && consumer != nil {
			s.recordInvocation(consumer.ID, "", req.APIID, 0, env, channel, store.OutcomeDenied, berr.CodeForbidden, started, 0, nil, "", traceID, req.AgentSessionID, 0)
		}
		return ConsumeResponse{}, err
	}
	rel, compiled, err := s.resolveRelease(ctx, req, env)
	if err != nil {
		return ConsumeResponse{}, err
	}
	if rel == nil {
		return ConsumeResponse{}, berr.New(berr.CodeNotFound, fmt.Sprintf("No active release for API %q in environment %q", req.APIID, env))
	}
	if req.ExpectedConsumer != "" && req.ExpectedConsumer != consumer.ID {
		return ConsumeResponse{}, berr.New(berr.CodeForbidden, "Credential belongs to a different application")
	}
	if req.ExpectedRelease != "" && req.ExpectedRelease != store.ReleaseRef(rel.APIID, env, rel.ReleaseNo) {
		return ConsumeResponse{}, berr.New(berr.CodeApprovalStale, "The published contract changed. Refresh and preview the active release.")
	}
	binding, err := s.resolveBinding(ctx, req, consumer.ID, env)
	if err != nil {
		return ConsumeResponse{}, err
	}
	if binding == nil || binding.RevokedAt != nil {
		s.recordInvocation(consumer.ID, "", req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, berr.CodeForbidden, started, 0, nil, "", traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, berr.New(berr.CodeForbidden, fmt.Sprintf("Consumer %q is not authorized to invoke API %q in environment %q", consumer.ID, req.APIID, env)).
			WithRemediation("request_access", "Ask an API administrator to grant an Access Binding for this API and environment.", false)
	}
	if !binding.ActiveAt(time.Now()) {
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, berr.CodeForbidden, started, 0, nil, "", traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, berr.New(berr.CodeForbidden, "Consumer access binding has expired")
	}
	sideEffect := "read"
	if compiled != nil && compiled.IR != nil && compiled.IR.SideEffect != "" {
		sideEffect = compiled.IR.SideEffect
	}
	if !ScopeAllows(req.Scopes, rel.APIID, env, sideEffect) {
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, berr.CodeForbidden, started, 0, nil, "", traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, berr.New(berr.CodeForbidden, "OAuth token scope does not permit this API")
	}
	quota, err := s.rateLimiter.AllowWithWindows(ctx, binding.ID, binding.RateLimitPerMin, binding.DailyRequestQuota, binding.MonthlyRequestQuota)
	if err != nil {
		s.publishRateLimitAlert(ctx, consumer.ID, binding.ID, req.APIID, env, err)
		s.countRateLimitRejection(releaseDatasource(req.APIID, rel, compiled))
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, berr.CodeRateLimited, started, 0, nil, "", traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, err
	}
	if !smoke {
		if err := s.rateLimiter.PrecheckBudgets(ctx, binding.ID, binding.DailyRowBudget, binding.MonthlyRowBudget, binding.DailyByteBudget); err != nil {
			s.publishRateLimitAlert(ctx, consumer.ID, binding.ID, req.APIID, env, err)
			s.countRateLimitRejection(releaseDatasource(req.APIID, rel, compiled))
			s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, berr.CodeRateLimited, started, 0, nil, "", traceID, req.AgentSessionID, 0)
			return ConsumeResponse{}, err
		}
	}
	paramHash := s.computeLoopKey(env, req)
	if err := s.loopBreaker.Check(ctx, consumer.ID, req.AgentSessionID, req.APIID, paramHash); err != nil {
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, berr.CodeLoopDetected, started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, err
	}
	if err := guardrails.RejectSpoofedActorParams(req.Params); err != nil {
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeError, errCodeOr(err, berr.CodeValidationFailed), started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, err
	}
	def, ir, err := compileRelease(req.APIID, rel, compiled)
	if err != nil {
		return ConsumeResponse{}, err
	}
	if smoke && ir.SideEffect != "read" {
		err := berr.New(berr.CodeValidationFailed, "Application smoke checks require a read-only release")
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeError, berr.CodeValidationFailed, started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, err
	}
	eff := contract.ProjectEffectiveFields(ir, env, binding.AllowedFields, binding.RateLimitPerMin)
	obo, err := s.resolveOBO(ctx, req, ir)
	if err != nil {
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, errCodeOr(err, berr.CodeOBORequired), started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, err
	}
	coercedParams, err := params.CoerceAndValidate(ir.Params, req.Params)
	if err != nil {
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeError, errCodeOr(err, berr.CodeValidationFailed), started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, err
	}
	fieldSel, err := guardrails.SelectFields(eff, req.RequestedFields)
	if err != nil {
		s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, errCodeOr(err, berr.CodeForbidden), started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
		return ConsumeResponse{}, err
	}

	execSQL, execParams, maxRows := ir.SQL, coercedParams, ir.Limits.MaxRows
	dialectHint, dsEnvHint, hasHint := s.catalog.GetDialectHint(ctx, ir.DataSource)
	if ir.Kind == contract.KindSQLRead || ir.Kind == contract.KindPythonTransform || ir.Kind == contract.KindStarlarkTransform {
		dialect := text.FirstNonEmpty(dialectHint, "postgresql")
		if execSQL, execParams, err = guardrails.ApplyDeclaredQuery(execSQL, dialect, ir.Query, req.Params, execParams); err != nil {
			return ConsumeResponse{}, err
		}
		if execSQL, execParams, err = guardrails.ApplyOBORowScope(execSQL, dialect, ir.Agentic, obo, execParams); err != nil {
			return ConsumeResponse{}, err
		}
		var cur *guardrails.KeysetCursor
		if req.Cursor != "" {
			if cur, err = guardrails.DecodeKeysetCursor(s.paramKey, req.Cursor, req.APIID, rel.ReleaseNo, rel.DefinitionHash); err != nil {
				return ConsumeResponse{}, err
			}
			if cur.Environment != "" && cur.Environment != env {
				return ConsumeResponse{}, berr.New(berr.CodeValidationFailed, "Pagination cursor environment mismatch")
			}
		}
		if ir.Pagination != nil && strings.EqualFold(ir.Pagination.Mode, "keyset") {
			var pageSize int
			if execSQL, pageSize, execParams, err = guardrails.ApplyKeysetPagination(execSQL, dialect, ir.Pagination, cur, req.PageSize, execParams); err != nil {
				return ConsumeResponse{}, err
			}
			if maxRows > 0 && pageSize > maxRows {
				pageSize = maxRows
			}
			maxRows = pageSize
		}
	}
	if binding.MaxRowsPerRequest > 0 && (maxRows <= 0 || binding.MaxRowsPerRequest < maxRows) {
		maxRows = binding.MaxRowsPerRequest
	}
	execCtx := executor.ExecutionContext{
		APIID: req.APIID, Environment: env, Kind: ir.Kind, Mode: text.FirstNonEmpty(req.Mode, "consume"), DataSourceID: ir.DataSource,
		SQL: execSQL, Params: execParams, TimeoutMs: ir.Limits.TimeoutMs, MaxRows: maxRows,
		IdempotencyKey: req.IdempotencyKey, ApprovalTicketID: req.ApprovalTicketID, Definition: &def,
		ConsumerID: consumer.ID,
	}
	if obo != nil {
		execCtx.ActorID = obo.AccountID
	}
	if smoke {
		execCtx.Mode = "consume"
	}
	if hasHint {
		execCtx.Dialect, execCtx.DatasourceEnv = dialectHint, dsEnvHint
	}
	runExec := func(execRunCtx context.Context) (ConsumeResponse, error) {
		var outcome executor.ExecutionOutcome
		var err error
		if ir.Kind == contract.KindWorkflow {
			req.Environment = env
			outcome, err = s.executeWorkflow(execRunCtx, req, consumer, ir, coercedParams)
		} else {
			outcome, err = s.executors.Execute(execRunCtx, execCtx)
		}
		if err != nil {
			return ConsumeResponse{}, err
		}
		return s.finalizeSelected(outcome, eff, fieldSel, req.MaxResponseBytes, ir.Pagination, rel, req.APIID, env, traceID, true)
	}

	var resp ConsumeResponse
	cacheEligible := !smoke && ir.Kind != contract.KindWorkflow && req.ReleaseOverride == nil && s.catalog.responses != nil && ir.Cache != nil && ir.Cache.Enabled &&
		ir.SideEffect == "read" && req.Mode != "debug" && req.Mode != "dry-run"
	if cacheEligible {
		ttl := time.Duration(ir.Cache.TTLSeconds) * time.Second
		if ttl <= 0 {
			ttl = 30 * time.Second
		}
		effNames := make([]string, len(eff.EffectiveFields))
		for i, f := range eff.EffectiveFields {
			effNames[i] = f.Name + ":" + string(f.Permission) + ":" + f.Mask
		}
		var oboID, oboDept, oboReg string
		if obo != nil {
			oboID, oboDept, oboReg = obo.AccountID, obo.Department, obo.Region
		}
		cKey := buildResponseCacheKey(req.APIID, env, rel.ReleaseNo, rel.DefinitionHash, paramHash, oboID, oboDept, oboReg, eff.ExplicitFields, binding.AllowedFields, effNames, req.RequestedFields, req.PageSize, req.MaxResponseBytes)
		var hit bool
		var ageSec int
		execTimeout := time.Duration(contract.EffectiveTimeoutMs(ir.Limits.TimeoutMs)) * time.Millisecond
		resp, hit, ageSec, err = s.catalog.responses.DoContext(ctx, cKey, req.APIID, ttl, ir.Cache.MaxEntries, func() (ConsumeResponse, error) {
			dCtx, dCancel := context.WithTimeout(context.WithoutCancel(ctx), execTimeout+5*time.Second)
			defer dCancel()
			return runExec(dCtx)
		})
		if err != nil {
			s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeError, errCodeOr(err, berr.CodeExecutionFailed), started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
			return ConsumeResponse{}, err
		}
		resp.Meta.TraceID = traceID
		resp.CacheTTLSec = int(ttl.Seconds())
		resp.CacheAgeSec = ageSec
		if hit {
			resp.CacheStatus = "HIT"
		} else {
			resp.CacheStatus = "MISS"
		}
	} else {
		resp, err = runExec(ctx)
		if err != nil {
			s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeError, errCodeOr(err, berr.CodeExecutionFailed), started, 0, nil, paramHash, traceID, req.AgentSessionID, 0)
			return ConsumeResponse{}, err
		}
	}
	if obo != nil {
		resp.Meta.DelegatedUserID = obo.AccountID
	}
	resp.Meta.ConsumerID = consumer.ID
	resp.RateLimit = &quota
	resp.Deprecated, resp.SunsetAt = ir.Deprecated, ir.SunsetAt
	fields := resp.Meta.ReturnedFields
	if smoke {
		fields = uniformRowFields(resp.Data)
	}
	if resp.CacheStatus != "HIT" && !smoke {
		if err := s.rateLimiter.CheckBudgets(ctx, binding.ID, int64(resp.Meta.RowCount), int64(resp.Meta.ByteLength),
			binding.DailyRowBudget, binding.MonthlyRowBudget, binding.DailyByteBudget); err != nil {
			s.publishRateLimitAlert(ctx, consumer.ID, binding.ID, req.APIID, env, err)
			s.countRateLimitRejection(ir.DataSource)
			s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeDenied, berr.CodeRateLimited, started, resp.Meta.RowCount, fields, paramHash, traceID, req.AgentSessionID, 0)
			return ConsumeResponse{}, err
		}
	}
	s.recordInvocation(consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, store.OutcomeAllow, "", started, resp.Meta.RowCount, fields, paramHash, traceID, req.AgentSessionID, int64(resp.Meta.ByteLength))
	return resp, nil
}

// Smoke evidence must describe the rows actually sent, including missing or
// unexpected keys. An empty or heterogeneous result cannot attest a field set.
func uniformRowFields(rows []map[string]any) []string {
	if len(rows) == 0 {
		return nil
	}
	fields := make([]string, 0, len(rows[0]))
	for name := range rows[0] {
		fields = append(fields, name)
	}
	for _, row := range rows[1:] {
		if len(row) != len(fields) {
			return nil
		}
		for _, name := range fields {
			if _, ok := row[name]; !ok {
				return nil
			}
		}
	}
	sort.Strings(fields)
	return fields
}

func (s *ExecutionService) ExecuteDebug(ctx context.Context, req DebugRequest) (ConsumeResponse, error) {
	traceID, env := observability.FromContext(ctx).TraceID, environment.Default(req.Environment)
	if err := guardrails.RejectSpoofedActorParams(req.Params); err != nil {
		return ConsumeResponse{}, err
	}
	var def contract.APIDefinition
	releaseNo := 0
	if req.DefinitionOverride != nil {
		def = *req.DefinitionOverride
	} else if rel, err := s.store.GetActiveRelease(ctx, req.APIID, env); err != nil {
		return ConsumeResponse{}, berr.Internal(berr.CodeExecutionFailed, "Load release for debug", err)
	} else if rel == nil {
		return ConsumeResponse{}, berr.New(berr.CodeNotFound, fmt.Sprintf("No active release for API %q in %q", req.APIID, env))
	} else if def, err = contract.DecodeStored(req.APIID, rel.DefinitionJSON); err != nil {
		return ConsumeResponse{}, err
	} else {
		releaseNo = rel.ReleaseNo
	}
	ir, err := contract.CompileCapabilityIR(req.APIID, def)
	if err != nil {
		return ConsumeResponse{}, err
	}
	if ir.Kind == contract.KindSQLWrite {
		return ConsumeResponse{}, berr.New(berr.CodeSQLRejected, "sql-write capabilities do not allow debug mode; use mode 'dry-run'")
	}
	coercedParams, err := params.CoerceAndValidate(ir.Params, req.Params)
	if err != nil {
		return ConsumeResponse{}, err
	}
	eff := contract.ProjectEffectiveFields(ir, env, nil, 0)
	fieldSel, err := guardrails.SelectFields(eff, req.RequestedFields)
	if err != nil {
		return ConsumeResponse{}, err
	}
	dialectHint, dsEnvHint, hasHint := s.catalog.GetDialectHint(ctx, ir.DataSource)
	execSQL, execParams := ir.SQL, coercedParams
	if ir.Kind == contract.KindSQLRead || ir.Kind == contract.KindPythonTransform || ir.Kind == contract.KindStarlarkTransform {
		dialect := text.FirstNonEmpty(dialectHint, "postgresql")
		if execSQL, execParams, err = guardrails.ApplyDeclaredQuery(execSQL, dialect, ir.Query, req.Params, execParams); err != nil {
			return ConsumeResponse{}, err
		}
	}
	execCtx := executor.ExecutionContext{
		APIID: req.APIID, Environment: env, Kind: ir.Kind, Mode: "debug", DataSourceID: ir.DataSource,
		SQL: execSQL, Params: execParams, TimeoutMs: tightenLimit(req.TimeoutMs, contract.EffectiveTimeoutMs(ir.Limits.TimeoutMs)),
		MaxRows: tightenLimit(req.MaxRows, contract.EffectiveMaxRows(ir.Limits.MaxRows)), Definition: &def,
	}
	if hasHint {
		execCtx.Dialect, execCtx.DatasourceEnv = dialectHint, dsEnvHint
	}
	var outcome executor.ExecutionOutcome
	if ir.Kind == contract.KindWorkflow {
		actor, err := s.store.GetAccount(ctx, req.ActorID)
		if err != nil {
			return ConsumeResponse{}, err
		}
		consumer := &store.ConsumerRecord{ID: store.WorkflowDebugIdentityID, Status: store.StatusActive}
		parent := ConsumeRequest{Environment: env, Channel: store.ChannelDebug, Mode: "debug", ReleaseOverride: &store.ReleaseRecord{}, BindingOverride: &store.AccessBindingRecord{ID: store.WorkflowDebugIdentityID}, OBOAccountOverride: actor}
		outcome, err = s.executeWorkflow(ctx, parent, consumer, ir, coercedParams)
		if err != nil {
			return ConsumeResponse{}, err
		}
	} else {
		outcome, err = s.executors.Execute(ctx, execCtx)
	}
	if err != nil {
		return ConsumeResponse{}, err
	}
	return s.finalizeSelected(outcome, eff, fieldSel, 0, nil, &store.ReleaseRecord{ReleaseNo: releaseNo}, req.APIID, env, traceID, ir.Kind == contract.KindWorkflow)
}

func (s *ExecutionService) finalizeResponse(outcome executor.ExecutionOutcome, eff contract.EffectiveContract, requestedFields []string, maxBytes int, pg *contract.PaginationConfig, rel *store.ReleaseRecord, apiID, env, traceID string, includeMeta bool) (ConsumeResponse, error) {
	sel, err := guardrails.SelectFields(eff, requestedFields)
	if err != nil {
		return ConsumeResponse{}, err
	}
	return s.finalizeSelected(outcome, eff, sel, maxBytes, pg, rel, apiID, env, traceID, includeMeta)
}

// finalizeSelected is finalizeResponse with the requested fields already
// resolved by guardrails.SelectFields, so a request resolves them once.
func (s *ExecutionService) finalizeSelected(outcome executor.ExecutionOutcome, eff contract.EffectiveContract, sel guardrails.FieldSelection, maxBytes int, pg *contract.PaginationConfig, rel *store.ReleaseRecord, apiID, env, traceID string, includeMeta bool) (ConsumeResponse, error) {
	maskedRows, returnedFields, omittedFields, err := guardrails.ApplyFieldSelection(outcome.Rows, eff, sel)
	if err != nil {
		return ConsumeResponse{}, err
	}
	rawData, keptCount, byteLen, byteTruncated, err := guardrails.EncodeBoundedJSON(maskedRows, maxBytes)
	if err != nil {
		return ConsumeResponse{}, err
	}
	budgetedRows, finalTruncated := maskedRows[:keptCount], outcome.Truncated || byteTruncated
	var nextCursor string
	if finalTruncated && pg != nil && strings.EqualFold(pg.Mode, "keyset") {
		if keptCount == 0 {
			return ConsumeResponse{}, berr.New(berr.CodeExecutionFailed, "Keyset page is empty after response byte budget truncation; increase maxResponseBytes")
		}
		if !keysetColumnsSafe(pg, eff) {
			return ConsumeResponse{}, berr.New(berr.CodeValidationFailed, "Keyset pagination cannot emit a cursor because an orderBy/keyColumns column is masked or denied", map[string]any{"field": "pagination.orderBy"})
		}
		vals, ok := guardrails.ExtractNextCursorValues(budgetedRows[keptCount-1], pg)
		if !ok && keptCount <= len(outcome.Rows) {
			// Requested fields may omit the orderBy/keyColumns columns even though
			// the caller is allowed to see them. The raw row still carries them,
			// and keysetColumnsSafe has already ruled out denied or masked
			// sort keys, so fall back to it instead of dropping the cursor.
			vals, ok = guardrails.ExtractNextCursorValues(outcome.Rows[keptCount-1], pg)
		}
		if !ok {
			return ConsumeResponse{}, berr.New(berr.CodeValidationFailed, "Keyset pagination cannot emit a cursor because an orderBy/keyColumns value is null or missing", map[string]any{"field": "pagination.orderBy"})
		}
		nextCursor, _ = guardrails.EncodeKeysetCursor(s.paramKey, guardrails.KeysetCursor{APIID: apiID, Environment: env, ReleaseNo: rel.ReleaseNo, DefinitionHash: rel.DefinitionHash, Values: vals})
	}
	var outMeta map[string]any
	if includeMeta {
		outMeta = outcome.Metadata
	}
	return ConsumeResponse{
		Data: budgetedRows, RawData: rawData, ETag: computeConsumeETag(rawData, budgetedRows, apiID, env, rel.ReleaseNo, keptCount, finalTruncated, nextCursor, returnedFields, omittedFields),
		Meta: ResponseMeta{
			API: apiID, Release: rel.ReleaseNo, Environment: env, RowCount: keptCount, Truncated: finalTruncated,
			OmittedFields: omittedFields, ReturnedFields: returnedFields, NextCursor: nextCursor, ByteLength: byteLen, TraceID: traceID, Metadata: outMeta,
		},
	}, nil
}

func computeConsumeETag(rawData json.RawMessage, fallback []map[string]any, apiID, env string, releaseNo, rowCount int, truncated bool, nextCursor string, returnedFields, omittedFields []string) string {
	h := sha256.New()
	var sep [1]byte
	var numBuf [24]byte
	if len(rawData) > 0 {
		_, _ = h.Write(rawData)
	} else if b, err := json.Marshal(fallback); err == nil {
		_, _ = h.Write(b)
	}
	_, _ = h.Write(sep[:])
	_, _ = h.Write([]byte(apiID))
	_, _ = h.Write(sep[:])
	_, _ = h.Write([]byte(env))
	_, _ = h.Write(sep[:])
	_, _ = h.Write(strconv.AppendInt(numBuf[:0], int64(releaseNo), 10))
	_, _ = h.Write(sep[:])
	_, _ = h.Write(strconv.AppendInt(numBuf[:0], int64(rowCount), 10))
	_, _ = h.Write(sep[:])
	if truncated {
		_, _ = h.Write([]byte{'1'})
	} else {
		_, _ = h.Write([]byte{'0'})
	}
	_, _ = h.Write(sep[:])
	_, _ = h.Write([]byte(nextCursor))
	for _, f := range returnedFields {
		_, _ = h.Write(sep[:])
		_, _ = h.Write([]byte(f))
	}
	_, _ = h.Write(sep[:])
	for _, f := range omittedFields {
		_, _ = h.Write(sep[:])
		_, _ = h.Write([]byte(f))
	}
	var sum [sha256.Size]byte
	var hexOut [16]byte
	hex.Encode(hexOut[:], h.Sum(sum[:0])[:8])
	return `W/"` + string(hexOut[:]) + `"`
}

func errCodeOr(err error, fb string) string {
	if be, ok := berr.AsBastionError(err); ok {
		return be.Code
	}
	return fb
}

func (s *ExecutionService) resolveConsumerAndCheckCIDR(ctx context.Context, req ConsumeRequest) (*store.ConsumerRecord, error) {
	cons := req.ConsumerOverride
	if cons == nil {
		var err error
		cons, err = s.AuthenticateConsumer(ctx, req.CredentialToken)
		if err != nil {
			return nil, err
		}
	}
	// Keep the identity on denial for invocation accounting.
	return cons, allowlist.Check(req.ClientIP, cons.AllowedCIDRs)
}

func (s *ExecutionService) resolveRelease(ctx context.Context, req ConsumeRequest, env string) (*store.ReleaseRecord, *CompiledRoute, error) {
	if req.ReleaseOverride != nil {
		return req.ReleaseOverride, nil, nil
	}
	if req.CompiledRouteOverride != nil && req.CompiledRouteOverride.Release != nil && req.CompiledRouteOverride.APIID == req.APIID && req.CompiledRouteOverride.Environment == env {
		return req.CompiledRouteOverride.Release, req.CompiledRouteOverride, nil
	}
	compiled, err := s.catalog.GetByAPIEnv(ctx, req.APIID, env)
	if err != nil {
		return nil, nil, berr.Internal(berr.CodeExecutionFailed, "Load active release", err)
	}
	if compiled != nil {
		return compiled.Release, compiled, nil
	}
	return nil, nil, nil
}
func (s *ExecutionService) resolveBinding(ctx context.Context, req ConsumeRequest, consumerID, env string) (*store.AccessBindingRecord, error) {
	if req.BindingOverride != nil {
		return req.BindingOverride, nil
	}
	b, err := s.catalog.getBindingCached(ctx, consumerID, req.APIID, env)
	if err != nil {
		return nil, berr.Internal(berr.CodeExecutionFailed, "Load access binding", err)
	}
	return b, nil
}
func (s *ExecutionService) resolveOBO(ctx context.Context, req ConsumeRequest, ir *contract.CapabilityIR) (*guardrails.OBOIdentity, error) {
	if req.OBOAccountOverride != nil && req.ConsumerOverride != nil {
		return &guardrails.OBOIdentity{AccountID: req.OBOAccountOverride.ID, Department: req.OBOAccountOverride.Department, Region: req.OBOAccountOverride.Region}, nil
	}
	if ir.Agentic == nil || !ir.Agentic.OBOEnabled {
		return nil, nil
	}
	tok := strings.TrimSpace(req.DelegatedUserToken)
	if tok != "" && authn.IsAuthorToken(tok) {
		tokHash := authn.HashToken(tok)
		if ident, ok := s.catalog.GetOBOAuthorCached(tokHash); ok && ident != nil {
			return ident, nil
		}
		ident, err := guardrails.ResolveOBOWithOIDC(ctx, s.store, ir.Agentic, tok, s.oidc)
		if err != nil {
			return nil, err
		}
		if ident != nil {
			s.catalog.SetOBOAuthorCached(tokHash, ident)
		}
		return ident, nil
	}
	return guardrails.ResolveOBOWithOIDC(ctx, s.store, ir.Agentic, req.DelegatedUserToken, s.oidc)
}
func compileRelease(apiID string, rel *store.ReleaseRecord, compiled *CompiledRoute) (contract.APIDefinition, *contract.CapabilityIR, error) {
	if compiled != nil && compiled.IR != nil {
		return compiled.Definition, compiled.IR, nil
	}
	return contract.CompileStored(apiID, rel.DefinitionJSON)
}

func keysetColumnsSafe(pg *contract.PaginationConfig, eff contract.EffectiveContract) bool {
	cols := guardrails.EffectiveKeysetOrderBy(pg)
	if len(cols) == 0 {
		return true
	}
	if len(eff.EffectiveFields) == 0 && !eff.ExplicitFields {
		denied := make(map[string]bool, len(eff.DeniedFields))
		for _, d := range eff.DeniedFields {
			denied[strings.ToLower(d)] = true
		}
		for _, ob := range cols {
			if denied[strings.ToLower(ob.Column)] {
				return false
			}
		}
		return true
	}
	allowed := make(map[string]contract.FieldDef, len(eff.EffectiveFields))
	for _, f := range eff.EffectiveFields {
		allowed[strings.ToLower(f.Name)] = f
	}
	for _, ob := range cols {
		if f, ok := allowed[strings.ToLower(ob.Column)]; !ok || strings.EqualFold(string(f.Permission), string(contract.FieldMasked)) || strings.TrimSpace(f.Mask) != "" {
			return false
		}
	}
	return true
}

func (s *ExecutionService) computeLoopKey(env string, req ConsumeRequest) string {
	mac := hmac.New(sha256.New, s.paramKey)
	var sep [1]byte
	var numBuf [24]byte
	_, _ = mac.Write([]byte(env))
	_, _ = mac.Write(sep[:])
	_, _ = mac.Write([]byte(req.Cursor))
	_, _ = mac.Write(sep[:])
	_, _ = mac.Write(strconv.AppendInt(numBuf[:0], int64(req.PageSize), 10))
	for _, f := range req.RequestedFields {
		_, _ = mac.Write(sep[:])
		_, _ = mac.Write([]byte(f))
	}
	if len(req.Params) > 0 {
		var stack [8]string
		keys := stack[:0]
		if len(req.Params) > len(stack) {
			keys = make([]string, 0, len(req.Params))
		}
		for k := range req.Params {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			_, _ = mac.Write(sep[:])
			_, _ = mac.Write([]byte(k))
			_, _ = mac.Write([]byte{'='})
			switch v := req.Params[k].(type) {
			case nil:
				_, _ = mac.Write([]byte("null"))
			case string:
				_, _ = mac.Write([]byte{'s'})
				_, _ = mac.Write([]byte(v))
			case bool:
				if v {
					_, _ = mac.Write([]byte{'b', '1'})
				} else {
					_, _ = mac.Write([]byte{'b', '0'})
				}
			case int:
				_, _ = mac.Write([]byte{'i'})
				_, _ = mac.Write(strconv.AppendInt(numBuf[:0], int64(v), 10))
			case int64:
				_, _ = mac.Write([]byte{'i'})
				_, _ = mac.Write(strconv.AppendInt(numBuf[:0], v, 10))
			case float64:
				_, _ = mac.Write([]byte{'f'})
				_, _ = mac.Write(strconv.AppendFloat(numBuf[:0], v, 'g', -1, 64))
			case json.Number:
				_, _ = mac.Write([]byte{'n'})
				_, _ = mac.Write([]byte(v.String()))
			default:
				if b, err := hash.CanonicalJSON(v); err == nil {
					_, _ = mac.Write(b)
				}
			}
		}
	}
	var sumBuf [sha256.Size]byte
	var hexOut [64]byte
	hex.Encode(hexOut[:], mac.Sum(sumBuf[:0]))
	return string(hexOut[:])
}

func tightenLimit(reqVal, v int) int {
	if reqVal > 0 && reqVal < v {
		return reqVal
	}
	return v
}

// publishRateLimitAlert emits one rate_limit.triggered event per binding per
// minute so an agent retry loop cannot flood notification channels.
func (s *ExecutionService) publishRateLimitAlert(ctx context.Context, consumerID, bindingID, apiID, env string, err error) {
	if s.store == nil || s.store.EventBus() == nil || bindingID == "" {
		return
	}
	minute := time.Now().UTC().Unix() / 60
	s.alertMu.Lock()
	if s.rateAlerts == nil {
		s.rateAlerts = map[string]int64{}
	}
	if s.rateAlerts[bindingID] == minute {
		s.alertMu.Unlock()
		return
	}
	if len(s.rateAlerts) > 1024 {
		clear(s.rateAlerts)
	}
	s.rateAlerts[bindingID] = minute
	s.alertMu.Unlock()
	payload := map[string]any{"bindingId": bindingID}
	if be, ok := berr.AsBastionError(err); ok && be.Details != nil {
		if window, ok := be.Details["window"]; ok {
			payload["window"] = fmt.Sprint(window)
		}
		if limit, ok := be.Details["limit"]; ok {
			payload["limit"] = limit
		}
		if budget, ok := be.Details["budget"]; ok {
			payload["reason"] = fmt.Sprint(budget) + " budget"
		}
	}
	_ = s.store.EventBus().Publish(ctx, store.DomainEvent{Type: "rate_limit.triggered", APIID: apiID, ConsumerID: consumerID, Environment: env, Payload: payload})
}
