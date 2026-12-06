package engine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/engine/ratelimit"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/params"
	"github.com/bastionsql/bastionsql/internal/observability"
	"github.com/bastionsql/bastionsql/internal/store"
)

// ConsumeRequest encapsulates a single consumer invocation from HTTP (/svc/*) or MCP (/mcp).
type ConsumeRequest struct {
	CredentialToken    string
	ConsumerOverride   *store.ConsumerRecord // Used by in-process acceptance overlay
	BindingOverride    *store.AccessBindingRecord
	ReleaseOverride    *store.ReleaseRecord
	OBOAccountOverride *store.AccountRecord
	APIID              string
	Environment        string
	Channel            string // "http" | "mcp"
	Params             map[string]any
	RequestedFields    []string
	DelegatedUserToken string
	IdempotencyKey     string
	ApprovalTicketID   string
	AgentSessionID     string
	Cursor             string
	PageSize           int
	MaxResponseBytes   int
	Mode               string // "consume" | "dry-run"
}

// DebugRequest encapsulates a control-plane debug run against a registered API or draft override.
type DebugRequest struct {
	ActorID            string
	APIID              string
	Environment        string
	Params             map[string]any
	RequestedFields    []string
	MaxRows            int
	TimeoutMs          int
	DefinitionOverride *contract.APIDefinition
}

// ConsumeResponse is the canonical BastionSQL response envelope ({data, meta}).
type ConsumeResponse struct {
	Data []map[string]any `json:"data"`
	Meta ResponseMeta     `json:"meta"`
}

type ResponseMeta struct {
	API            string         `json:"api"`
	Release        int            `json:"release"`
	Environment    string         `json:"environment"`
	RowCount       int            `json:"rowCount"`
	Truncated      bool           `json:"truncated"`
	OmittedFields  []string       `json:"omittedFields,omitempty"`
	ReturnedFields []string       `json:"returnedFields,omitempty"`
	NextCursor     string         `json:"nextCursor,omitempty"`
	ByteLength     int            `json:"byteLength"`
	TraceID        string         `json:"traceId"`
	Metadata       map[string]any `json:"metadata,omitempty"`
}

// ExecutionService unifies authentication, binding, rate limit, guardrails, execution, and audit.
type ExecutionService struct {
	store       store.Store
	executors   *executor.Registry
	rateLimiter *ratelimit.Limiter
	loopBreaker *guardrails.LoopBreaker
	paramKey    []byte
}

func NewExecutionService(
	st store.Store,
	executors *executor.Registry,
	limiter *ratelimit.Limiter,
	loopBreaker *guardrails.LoopBreaker,
	paramHashKey []byte,
) *ExecutionService {
	if limiter == nil {
		limiter = ratelimit.NewLimiter(nil)
	}
	if loopBreaker == nil {
		loopBreaker = guardrails.NewLoopBreaker(nil, 30*time.Second, 5)
	}
	if len(paramHashKey) == 0 {
		paramHashKey = []byte("bastionsql-default-param-hash-key")
	}
	return &ExecutionService{
		store:       st,
		executors:   executors,
		rateLimiter: limiter,
		loopBreaker: loopBreaker,
		paramKey:    append([]byte(nil), paramHashKey...),
	}
}

func (s *ExecutionService) AuthenticateConsumer(ctx context.Context, bearerToken string) (*store.ConsumerRecord, error) {
	tok := strings.TrimSpace(bearerToken)
	if tok == "" {
		return nil, berr.New(berr.CodeUnauthenticated, "Missing consumer credential")
	}
	if !strings.HasPrefix(tok, "bsql_c_") {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid consumer credential prefix; expected bsql_c_*")
	}
	h := hash.SHA256Hex([]byte(tok))
	cons, err := s.store.AuthenticateConsumerBySecretHash(ctx, h)
	if err != nil {
		return nil, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Authenticate consumer: %v", err))
	}
	if cons == nil {
		return nil, berr.New(berr.CodeUnauthenticated, "Invalid, expired, or revoked consumer credential")
	}
	return cons, nil
}

func (s *ExecutionService) ExecuteConsume(ctx context.Context, req ConsumeRequest) (ConsumeResponse, error) {
	started := time.Now()
	traceID := observability.FromContext(ctx).TraceID

	env := strings.TrimSpace(req.Environment)
	if env == "" {
		env = "prod"
	}
	channel := req.Channel
	if channel == "" {
		channel = "http"
	}

	var consumer *store.ConsumerRecord
	var err error
	if req.ConsumerOverride != nil {
		consumer = req.ConsumerOverride
	} else {
		consumer, err = s.AuthenticateConsumer(ctx, req.CredentialToken)
		if err != nil {
			return ConsumeResponse{}, err
		}
	}

	var rel *store.ReleaseRecord
	if req.ReleaseOverride != nil {
		rel = req.ReleaseOverride
	} else {
		rel, err = s.store.GetActiveRelease(ctx, req.APIID, env)
		if err != nil {
			return ConsumeResponse{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Load active release: %v", err))
		}
	}
	if rel == nil {
		return ConsumeResponse{}, berr.New(berr.CodeNotFound, fmt.Sprintf("No active release for API %q in environment %q", req.APIID, env))
	}

	var binding *store.AccessBindingRecord
	if req.BindingOverride != nil {
		binding = req.BindingOverride
	} else {
		binding, err = s.store.GetBinding(ctx, consumer.ID, req.APIID, env)
		if err != nil {
			return ConsumeResponse{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Load access binding: %v", err))
		}
	}
	if binding == nil || binding.RevokedAt != nil {
		return ConsumeResponse{}, berr.New(
			berr.CodeForbidden,
			fmt.Sprintf("Consumer %q is not authorized to invoke API %q in environment %q", consumer.ID, req.APIID, env),
		).WithRemediation("request_access", "Ask an API administrator to grant an Access Binding for this API and environment.", false)
	}
	if binding.ExpiresAt != nil && binding.ExpiresAt.Before(time.Now().UTC()) {
		return ConsumeResponse{}, berr.New(berr.CodeForbidden, "Consumer access binding has expired")
	}

	// Rate limit & Loop breaker
	if err := s.rateLimiter.Allow(ctx, binding.ID, binding.RateLimitPerMin); err != nil {
		s.recordInvocation(ctx, consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, "denied", berr.CodeRateLimited, started, 0, nil, "", traceID)
		return ConsumeResponse{}, err
	}

	paramBytes, _ := hash.CanonicalJSON(req.Params)
	paramHash := hash.HMACSHA256Hex(s.paramKey, paramBytes)

	if err := s.loopBreaker.Check(ctx, consumer.ID, req.AgentSessionID, req.APIID, paramHash); err != nil {
		s.recordInvocation(ctx, consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, "denied", berr.CodeLoopDetected, started, 0, nil, paramHash, traceID)
		return ConsumeResponse{}, err
	}

	if err := guardrails.RejectSpoofedActorParams(req.Params); err != nil {
		return ConsumeResponse{}, err
	}

	var def contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
		return ConsumeResponse{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Corrupt release definition: %v", err))
	}
	ir, err := contract.CompileCapabilityIR(req.APIID, def)
	if err != nil {
		return ConsumeResponse{}, err
	}
	eff := contract.ProjectEffectiveFields(ir, env, binding.AllowedFields, binding.RateLimitPerMin)

	var obo *guardrails.OBOIdentity
	if req.OBOAccountOverride != nil && req.ConsumerOverride != nil {
		obo = &guardrails.OBOIdentity{
			AccountID:  req.OBOAccountOverride.ID,
			Department: req.OBOAccountOverride.Department,
			Region:     req.OBOAccountOverride.Region,
		}
	} else {
		obo, err = guardrails.ResolveOBO(ctx, s.store, ir.Agentic, req.DelegatedUserToken)
	}
	if err != nil {
		code := berr.CodeOBORequired
		if be, ok := berr.AsBastionError(err); ok {
			code = be.Code
		}
		s.recordInvocation(ctx, consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, "denied", code, started, 0, nil, paramHash, traceID)
		return ConsumeResponse{}, err
	}

	coercedParams, err := params.CoerceAndValidate(ir.Params, req.Params)
	if err != nil {
		return ConsumeResponse{}, err
	}

	// Pre-validate explicit requestedFields before hitting database
	if _, _, _, err := guardrails.ApplyFieldGuardrails(nil, eff, req.RequestedFields); err != nil {
		return ConsumeResponse{}, err
	}

	execSQL := ir.SQL
	execParams := coercedParams
	maxRows := ir.Limits.MaxRows

	if ir.Kind == contract.KindSQLRead {
		dialect := "postgresql"
		if ir.DataSource != "" {
			if dsRec, _, dsErr := s.store.GetDatasource(ctx, ir.DataSource); dsErr == nil && dsRec != nil {
				dialect = dsRec.Dialect
			}
		}

		execSQL, execParams, err = guardrails.ApplyOBORowScope(execSQL, dialect, ir.Agentic, obo, execParams)
		if err != nil {
			return ConsumeResponse{}, err
		}

		var cur *guardrails.KeysetCursor
		if req.Cursor != "" {
			cur, err = guardrails.DecodeKeysetCursor(s.paramKey, req.Cursor, req.APIID, rel.ReleaseNo, rel.DefinitionHash)
			if err != nil {
				return ConsumeResponse{}, err
			}
		}
		if ir.Pagination != nil && strings.EqualFold(ir.Pagination.Mode, "keyset") {
			var pageSize int
			execSQL, pageSize, execParams, err = guardrails.ApplyKeysetPagination(execSQL, dialect, ir.Pagination, cur, req.PageSize, execParams)
			if err != nil {
				return ConsumeResponse{}, err
			}
			maxRows = pageSize
		}
	}

	mode := req.Mode
	if mode == "" {
		mode = "consume"
	}

	outcome, err := s.executors.Execute(ctx, executor.ExecutionContext{
		APIID:            req.APIID,
		Environment:      env,
		Kind:             ir.Kind,
		Mode:             mode,
		DataSourceID:     ir.DataSource,
		SQL:              execSQL,
		Params:           execParams,
		TimeoutMs:        ir.Limits.TimeoutMs,
		MaxRows:          maxRows,
		IdempotencyKey:   req.IdempotencyKey,
		ApprovalTicketID: req.ApprovalTicketID,
		Definition:       &def,
	})
	if err != nil {
		errCode := berr.CodeExecutionFailed
		if be, ok := berr.AsBastionError(err); ok {
			errCode = be.Code
		}
		s.recordInvocation(ctx, consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, "error", errCode, started, 0, nil, paramHash, traceID)
		return ConsumeResponse{}, err
	}

	// Build nextCursor before masking removes sort columns if needed (keyset columns should be Allowed)
	var nextCursor string
	if outcome.Truncated && ir.Pagination != nil && strings.EqualFold(ir.Pagination.Mode, "keyset") && len(outcome.Rows) > 0 {
		if vals, ok := guardrails.ExtractNextCursorValues(outcome.Rows[len(outcome.Rows)-1], ir.Pagination); ok {
			nextCursor, _ = guardrails.EncodeKeysetCursor(s.paramKey, guardrails.KeysetCursor{
				APIID:          req.APIID,
				ReleaseNo:      rel.ReleaseNo,
				DefinitionHash: rel.DefinitionHash,
				Values:         vals,
			})
		}
	}

	maskedRows, returnedFields, omittedFields, err := guardrails.ApplyFieldGuardrails(outcome.Rows, eff, req.RequestedFields)
	if err != nil {
		return ConsumeResponse{}, err
	}

	budgetedRows, byteLen, byteTruncated := guardrails.EnforceByteBudget(maskedRows, req.MaxResponseBytes)
	finalTruncated := outcome.Truncated || byteTruncated

	s.recordInvocation(ctx, consumer.ID, binding.ID, req.APIID, rel.ReleaseNo, env, channel, "allow", "", started, len(budgetedRows), returnedFields, paramHash, traceID)

	return ConsumeResponse{
		Data: budgetedRows,
		Meta: ResponseMeta{
			API:            req.APIID,
			Release:        rel.ReleaseNo,
			Environment:    env,
			RowCount:       len(budgetedRows),
			Truncated:      finalTruncated,
			OmittedFields:  omittedFields,
			ReturnedFields: returnedFields,
			NextCursor:     nextCursor,
			ByteLength:     byteLen,
			TraceID:        traceID,
			Metadata:       outcome.Metadata,
		},
	}, nil
}

// ExecuteDebug executes a governed read-only debug run against an API's active release.
func (s *ExecutionService) ExecuteDebug(ctx context.Context, req DebugRequest) (ConsumeResponse, error) {
	traceID := observability.FromContext(ctx).TraceID
	env := req.Environment
	if env == "" {
		env = "prod"
	}
	var def contract.APIDefinition
	releaseNo := 0
	if req.DefinitionOverride != nil {
		def = *req.DefinitionOverride
	} else {
		rel, err := s.store.GetActiveRelease(ctx, req.APIID, env)
		if err != nil {
			return ConsumeResponse{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Load release for debug: %v", err))
		}
		if rel == nil {
			return ConsumeResponse{}, berr.New(berr.CodeNotFound, fmt.Sprintf("No active release for API %q in %q", req.APIID, env))
		}
		if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
			return ConsumeResponse{}, err
		}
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
	maxRows := ir.Limits.MaxRows
	if req.MaxRows > 0 && req.MaxRows < maxRows {
		maxRows = req.MaxRows
	}
	timeoutMs := ir.Limits.TimeoutMs
	if req.TimeoutMs > 0 && req.TimeoutMs < timeoutMs {
		timeoutMs = req.TimeoutMs
	}
	outcome, err := s.executors.Execute(ctx, executor.ExecutionContext{
		APIID:        req.APIID,
		Environment:  env,
		Kind:         ir.Kind,
		Mode:         "debug",
		DataSourceID: ir.DataSource,
		SQL:          ir.SQL,
		Params:       coercedParams,
		TimeoutMs:    timeoutMs,
		MaxRows:      maxRows,
		Definition:   &def,
	})
	if err != nil {
		return ConsumeResponse{}, err
	}
	eff := contract.ProjectEffectiveFields(ir, env, nil, 0)
	maskedRows, returnedFields, omittedFields, err := guardrails.ApplyFieldGuardrails(outcome.Rows, eff, req.RequestedFields)
	if err != nil {
		return ConsumeResponse{}, err
	}
	budgetedRows, byteLen, byteTruncated := guardrails.EnforceByteBudget(maskedRows, 0)
	return ConsumeResponse{
		Data: budgetedRows,
		Meta: ResponseMeta{
			API:            req.APIID,
			Release:        releaseNo,
			Environment:    env,
			RowCount:       len(budgetedRows),
			Truncated:      outcome.Truncated || byteTruncated,
			OmittedFields:  omittedFields,
			ReturnedFields: returnedFields,
			ByteLength:     byteLen,
			TraceID:        traceID,
		},
	}, nil
}

func (s *ExecutionService) recordInvocation(
	ctx context.Context,
	consumerID, bindingID, apiID string,
	releaseNo int,
	env, channel, outcome, errorCode string,
	started time.Time,
	rowCount int,
	returnedFields []string,
	paramHash, traceID string,
) {
	if s.store == nil || bindingID == "" {
		return
	}
	var b [8]byte
	_, _ = rand.Read(b[:])
	_ = s.store.RecordInvocation(ctx, store.InvocationRecord{
		ID:             "inv_" + hex.EncodeToString(b[:]),
		ConsumerID:     consumerID,
		BindingID:      bindingID,
		APIID:          apiID,
		ReleaseNo:      releaseNo,
		Environment:    env,
		Channel:        channel,
		Outcome:        outcome,
		ErrorCode:      errorCode,
		DurationMs:     int(time.Since(started).Milliseconds()),
		RowCount:       rowCount,
		ReturnedFields: returnedFields,
		ParamHash:      paramHash,
		TraceID:        traceID,
	})
}
