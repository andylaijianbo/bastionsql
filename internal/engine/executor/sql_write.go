package executor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/bastionsql/bastionsql/internal/store/idempotency"
)

// WriteTicketVerifier validates a batch write approval ticket (bsql_wtk_*).
type WriteTicketVerifier func(ctx context.Context, ticketID, apiID, env string, estimatedRows int) error

// SQLWriteOptions configures governed SQL write execution and 3-state lease idempotency.
type SQLWriteOptions struct {
	Datasources           *datasource.Registry
	Analyzer              *sqlast.Analyzer
	Ledger                *idempotency.Ledger
	Store                 store.Store
	DefaultBatchThreshold int
	LeaseOwner            string
	LeaseTTL              time.Duration
	VerifyTicket          WriteTicketVerifier
	// OnAfterBusinessCommit is a test-only fault hook invoked right after DB COMMIT
	// and before ledger.Complete to simulate an in-doubt cross-DB crash window.
	OnAfterBusinessCommit func() error
}

// SQLWriteExecutor implements governed `sql-write` with dry-run, batch threshold approval,
// and 3-state cross-instance lease idempotency.
type SQLWriteExecutor struct {
	datasources           *datasource.Registry
	analyzer              *sqlast.Analyzer
	ledger                *idempotency.Ledger
	store                 store.Store
	defaultBatchThreshold int
	leaseOwner            string
	leaseTTL              time.Duration
	verifyTicket          WriteTicketVerifier
	onAfterCommit         func() error
}

func NewSQLWriteExecutor(opts SQLWriteOptions) *SQLWriteExecutor {
	threshold := opts.DefaultBatchThreshold
	if threshold <= 0 {
		threshold = 100
	}
	ttl := opts.LeaseTTL
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	owner := opts.LeaseOwner
	if owner == "" {
		owner = "bastion-instance"
	}
	verifier := opts.VerifyTicket
	if verifier == nil && opts.Store != nil {
		verifier = DefaultStoreTicketVerifier(opts.Store)
	}
	return &SQLWriteExecutor{
		datasources:           opts.Datasources,
		analyzer:              opts.Analyzer,
		ledger:                opts.Ledger,
		store:                 opts.Store,
		defaultBatchThreshold: threshold,
		leaseOwner:            owner,
		leaseTTL:              ttl,
		verifyTicket:          verifier,
		onAfterCommit:         opts.OnAfterBusinessCommit,
	}
}

func (e *SQLWriteExecutor) Kind() contract.CapabilityKind {
	return contract.KindSQLWrite
}

func (e *SQLWriteExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	if e.datasources == nil || e.analyzer == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, "SQLWriteExecutor is not initialized")
	}
	if execCtx.Mode == "debug" {
		return ExecutionOutcome{}, berr.New(berr.CodeSQLRejected, "sql-write capabilities do not allow debug mode; use mode 'dry-run'")
	}
	dsID := strings.TrimSpace(execCtx.DataSourceID)
	if dsID == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "Data source ID is required for sql-write execution")
	}
	if strings.TrimSpace(execCtx.SQL) == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "SQL statement text is required for sql-write execution")
	}

	env := execCtx.Environment
	if env == "" {
		env = "prod"
	}

	rec, err := e.datasources.GetMetadata(ctx, dsID)
	if err != nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Load datasource %q: %v", dsID, err), map[string]any{"retry": true})
	}
	if rec == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q not found", dsID))
	}
	dsEnv := rec.Environment
	if dsEnv == "" {
		dsEnv = "prod"
	}
	if dsEnv != env {
		return ExecutionOutcome{}, berr.New(berr.CodeForbidden, fmt.Sprintf("Data source %q belongs to %q and cannot serve %q", dsID, dsEnv, env))
	}

	analysis, err := e.analyzer.ValidateSingleWrite(execCtx.SQL, rec.Dialect)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	driverArgs, err := bindOrderedArgs(analysis.Bindings, execCtx.Params)
	if err != nil {
		return ExecutionOutcome{}, err
	}

	batchThreshold := e.defaultBatchThreshold
	if execCtx.Definition != nil && execCtx.Definition.API.Limits.BatchThreshold > 0 {
		batchThreshold = execCtx.Definition.API.Limits.BatchThreshold
	}
	timeoutMs := execCtx.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 3000
	}
	maxRows := execCtx.MaxRows
	if maxRows <= 0 {
		maxRows = 100
	}

	estRows, err := e.datasources.EstimateWriteRows(ctx, dsID, analysis.DriverSQL, driverArgs, timeoutMs)
	if err != nil {
		return ExecutionOutcome{}, err
	}

	if execCtx.Mode == "dry-run" {
		return ExecutionOutcome{
			Rows:      []map[string]any{},
			RowCount:  0,
			Truncated: false,
			Metadata: map[string]any{
				"dryRun": true,
				"impactSummary": map[string]any{
					"operation":        analysis.StatementType,
					"tables":           analysis.Tables,
					"hasWhere":         analysis.HasWhere,
					"estimatedRows":    estRows,
					"batchThreshold":   batchThreshold,
					"requiresApproval": estRows > batchThreshold,
				},
			},
		}, nil
	}

	idemKey := strings.TrimSpace(execCtx.IdempotencyKey)
	if idemKey == "" {
		return ExecutionOutcome{}, berr.New(
			berr.CodeValidationFailed,
			"Idempotency-Key is required for sql-write execution",
			map[string]any{"field": "idempotencyKey"},
		)
	}

	ticketID := strings.TrimSpace(execCtx.ApprovalTicketID)
	if estRows > batchThreshold {
		if ticketID == "" {
			return ExecutionOutcome{}, berr.New(
				berr.CodeWriteApprovalRequired,
				fmt.Sprintf("Write affecting estimated %d row(s) exceeds batch threshold (%d) and requires an approval ticket", estRows, batchThreshold),
				map[string]any{"estimatedRows": estRows, "batchThreshold": batchThreshold},
			)
		}
		if e.verifyTicket != nil {
			if err := e.verifyTicket(ctx, ticketID, execCtx.APIID, env, estRows); err != nil {
				return ExecutionOutcome{}, err
			}
		}
	}

	if e.ledger == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, "Write idempotency ledger is not initialized")
	}

	fpBytes, err := hash.CanonicalJSON(map[string]any{
		"dsId":   dsID,
		"apiId":  execCtx.APIID,
		"env":    env,
		"sql":    analysis.DriverSQL,
		"params": execCtx.Params,
	})
	if err != nil {
		return ExecutionOutcome{}, err
	}
	fingerprint := hash.SHA256Hex(fpBytes)

	claim, err := e.ledger.Claim(ctx, idempotency.ClaimRequest{
		DatasourceID: dsID,
		APIID:        execCtx.APIID,
		Key:          idemKey,
		Fingerprint:  fingerprint,
		LeaseOwner:   e.leaseOwner,
		LeaseTTL:     e.leaseTTL,
	})
	if err != nil {
		if be, ok := berr.AsBastionError(err); ok && be.Code == berr.CodeIdempotencyUncertain {
			e.recordAuditSafe(ctx, "write.idempotency.uncertain", execCtx.APIID, fmt.Sprintf("Blocked replay for uncertain key %s", idemKey))
		}
		return ExecutionOutcome{}, err
	}

	if claim.Status == idempotency.ClaimCompleted {
		var replayed ExecutionOutcome
		if err := json.Unmarshal(claim.ResponseJSON, &replayed); err == nil {
			if replayed.Metadata == nil {
				replayed.Metadata = map[string]any{}
			}
			replayed.Metadata["replayed"] = true
			e.recordAuditSafe(ctx, "write.idempotency.replayed", execCtx.APIID, fmt.Sprintf("Replayed completed write for key %s", idemKey))
			return replayed, nil
		}
	}

	// Acquired fresh IN_FLIGHT lease: execute transactional business write.
	wRes, execErr := e.datasources.ExecuteWrite(ctx, dsID, analysis.DriverSQL, driverArgs, timeoutMs, maxRows)
	if execErr != nil {
		_ = e.ledger.Abort(context.Background(), dsID, execCtx.APIID, idemKey, berr.CodeExecutionFailed)
		return ExecutionOutcome{}, execErr
	}

	outcome := ExecutionOutcome{
		Rows:      wRes.Rows,
		RowCount:  wRes.RowCount,
		Truncated: wRes.Truncated,
		DriverSQL: wRes.DriverSQL,
		Metadata: map[string]any{
			"idempotencyKey":   idemKey,
			"approvalTicketId": ticketID,
			"replayed":         false,
		},
	}

	if e.onAfterCommit != nil {
		if hookErr := e.onAfterCommit(); hookErr != nil {
			// Simulate process crash after business DB COMMIT and before ledger.Complete!
			return ExecutionOutcome{}, hookErr
		}
	}

	rawOutcome, err := json.Marshal(outcome)
	if err != nil {
		_ = e.ledger.MarkUncertain(context.Background(), dsID, execCtx.APIID, idemKey, berr.CodeExecutionFailed)
		return ExecutionOutcome{}, err
	}
	if err := e.ledger.Complete(context.Background(), dsID, execCtx.APIID, idemKey, 200, rawOutcome); err != nil {
		_ = e.ledger.MarkUncertain(context.Background(), dsID, execCtx.APIID, idemKey, berr.CodeIdempotencyUncertain)
		return ExecutionOutcome{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Persist completed write idempotency outcome: %v", err))
	}

	e.recordAuditSafe(ctx, "write.executed", execCtx.APIID, fmt.Sprintf("Executed write for key %s (rows=%d)", idemKey, outcome.RowCount))
	return outcome, nil
}

func (e *SQLWriteExecutor) recordAuditSafe(ctx context.Context, action, resourceID, summary string) {
	if e.store == nil {
		return
	}
	_, _ = e.store.AppendAudit(ctx, audit.Event{
		EventID:      fmt.Sprintf("evt-%d", time.Now().UnixNano()),
		ActorID:      e.leaseOwner,
		Action:       action,
		ResourceType: "api",
		ResourceID:   resourceID,
		Summary:      summary,
	})
}

// DefaultStoreTicketVerifier verifies bsql_wtk_* tickets persisted in Store.
func DefaultStoreTicketVerifier(st store.Store) WriteTicketVerifier {
	return func(ctx context.Context, ticketID, apiID, env string, estimatedRows int) error {
		if !strings.HasPrefix(ticketID, "bsql_wtk_") {
			return berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Invalid write approval ticket %q", ticketID))
		}
		t, err := st.GetWriteTicket(ctx, ticketID)
		if err != nil {
			return berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Verify write approval ticket: %v", err))
		}
		if t == nil || t.APIID != apiID || t.Environment != env {
			return berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Write approval ticket %q is not valid for API %q (%s)", ticketID, apiID, env))
		}
		if t.ExpiresAt != nil && t.ExpiresAt.Before(time.Now().UTC()) {
			return berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Write approval ticket %q has expired", ticketID))
		}
		if estimatedRows > t.MaxEstimatedRows {
			return berr.New(
				berr.CodeWriteApprovalRequired,
				fmt.Sprintf("Estimated rows (%d) exceeds ticket %q maxEstimatedRows (%d)", estimatedRows, ticketID, t.MaxEstimatedRows),
			)
		}
		return nil
	}
}

var ErrSimulatedCrashAfterCommit = errors.New("simulated process crash after business DB COMMIT and before ledger Complete")
