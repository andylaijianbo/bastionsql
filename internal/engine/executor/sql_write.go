package executor

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/idempotency"
)

// WriteTicketVerifier validates and consumes an approval ticket, returning the
// maximum number of rows the ticket authorizes the statement to change.
type WriteTicketVerifier func(ctx context.Context, ticketID, apiID, env string, estimatedRows int) (int, error)

type SQLWriteOptions struct {
	Datasources           *datasource.Registry
	Analyzer              *sqlast.Analyzer
	Ledger                *idempotency.Ledger
	Store                 store.Store
	DefaultBatchThreshold int
	LeaseOwner            string
	LeaseTTL              time.Duration
	VerifyTicket          WriteTicketVerifier
	OnAfterBusinessCommit func() error
}

type SQLWriteExecutor struct {
	datasources           *datasource.Registry
	analyzer              *sqlast.Analyzer
	ledger                *idempotency.Ledger
	store                 store.Store
	defaultBatchThreshold int
	leaseOwner            string
	leaseTTL              time.Duration
	leaseTTLConfigured    bool
	verifyTicket          WriteTicketVerifier
	onAfterCommit         func() error
}

func NewSQLWriteExecutor(opts SQLWriteOptions) *SQLWriteExecutor {
	threshold, ttl, owner, verifier := opts.DefaultBatchThreshold, opts.LeaseTTL, opts.LeaseOwner, opts.VerifyTicket
	if threshold <= 0 {
		threshold = contract.DefaultBatchThreshold
	}
	if ttl <= 0 {
		ttl = idempotency.DefaultLeaseTTL
	}
	if owner == "" {
		// One executor per process, so this distinguishes replicas sharing a ledger.
		owner = ids.New("inst_", 16)
	}
	if verifier == nil && opts.Store != nil {
		verifier = DefaultStoreTicketVerifier(opts.Store)
	}
	return &SQLWriteExecutor{
		datasources: opts.Datasources, analyzer: opts.Analyzer, ledger: opts.Ledger, store: opts.Store,
		defaultBatchThreshold: threshold, leaseOwner: owner, leaseTTL: ttl, leaseTTLConfigured: opts.LeaseTTL > 0, verifyTicket: verifier, onAfterCommit: opts.OnAfterBusinessCommit,
	}
}

func (e *SQLWriteExecutor) Kind() contract.CapabilityKind { return contract.KindSQLWrite }

func (e *SQLWriteExecutor) Execute(ctx context.Context, execCtx ExecutionContext) (ExecutionOutcome, error) {
	switch execCtx.Mode {
	case "", "consume", "dry-run":
	case "debug":
		return ExecutionOutcome{}, berr.New(berr.CodeSQLRejected, "sql-write capabilities do not allow debug mode; use mode 'dry-run'")
	default:
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported execution mode %q for sql-write", execCtx.Mode))
	}
	dsID, env, dialect, err := resolveSQLTarget(ctx, e.datasources, e.analyzer, execCtx, "sql-write")
	if err != nil {
		return ExecutionOutcome{}, err
	}
	_, endAnalyze := startAnalyzeSpan(ctx, dsID, dialect, "write")
	analysis, err := e.analyzer.ValidateSingleWrite(execCtx.SQL, dialect)
	endAnalyze.Finish(err, nil)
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
	estRows, err := e.datasources.EstimateWriteRows(ctx, dsID, analysis.DriverSQL, driverArgs, execCtx.TimeoutMs)
	if err != nil {
		return ExecutionOutcome{}, err
	}
	if execCtx.Mode == "dry-run" {
		return ExecutionOutcome{
			Rows: []map[string]any{},
			Metadata: map[string]any{"dryRun": true, "impactSummary": map[string]any{
				"operation": analysis.StatementType, "tables": analysis.Tables, "hasWhere": analysis.HasWhere,
				"estimatedRows": estRows, "batchThreshold": batchThreshold, "requiresApproval": estRows > batchThreshold,
			}},
		}, nil
	}
	clientKey := strings.TrimSpace(execCtx.IdempotencyKey)
	if clientKey == "" {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "Idempotency-Key is required for sql-write execution", map[string]any{"field": "idempotencyKey"})
	}
	if len(clientKey) > 255 {
		return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "Idempotency-Key must be at most 255 characters", map[string]any{"field": "idempotencyKey"})
	}
	for _, r := range clientKey {
		if r < 0x20 || r == 0x7f {
			return ExecutionOutcome{}, berr.New(berr.CodeValidationFailed, "Idempotency-Key must not contain control characters", map[string]any{"field": "idempotencyKey"})
		}
	}
	// Keys are namespaced per caller: two consumers (or two OBO users of one
	// consumer) that pick the same key must never replay each other's result.
	// Encode consumer and actor separately with length prefixes so a '/' or
	// delimiter inside an ID cannot collide two distinct (consumer, actor) pairs.
	principal := execCtx.CallerPrincipal()
	idemKey := clientKey
	if execCtx.ConsumerID != "" {
		scope := fmt.Sprintf("c:%d:%s", len(execCtx.ConsumerID), execCtx.ConsumerID)
		if execCtx.ActorID != "" {
			scope += fmt.Sprintf("|a:%d:%s", len(execCtx.ActorID), execCtx.ActorID)
		}
		idemKey = scope + "\x1f" + clientKey
	}
	if e.ledger == nil {
		return ExecutionOutcome{}, berr.New(berr.CodeDatasourceUnavailable, "Write idempotency ledger is not initialized")
	}
	fpBytes, err := hash.CanonicalJSON(map[string]any{"dsId": dsID, "apiId": execCtx.APIID, "env": env, "consumerId": execCtx.ConsumerID, "actorId": execCtx.ActorID, "sql": analysis.DriverSQL, "params": execCtx.Params})
	if err != nil {
		return ExecutionOutcome{}, err
	}
	// The lease must outlive the write timeout; otherwise a slow write (timeout
	// up to 120s) loses its lease at 30s, a concurrent retry marks the key
	// UNCERTAIN, and the clean commit can never record its result. Only apply
	// this floor to the default lease; an explicitly configured LeaseTTL is
	// honored as given (callers may deliberately want short leases).
	leaseTTL := e.leaseTTL
	if !e.leaseTTLConfigured && execCtx.TimeoutMs > 0 {
		if minTTL := time.Duration(execCtx.TimeoutMs)*time.Millisecond + 30*time.Second; minTTL > leaseTTL {
			leaseTTL = minTTL
		}
	}
	scopedAPIID := env + ":" + execCtx.APIID
	claim, err := e.ledger.Claim(ctx, idempotency.ClaimRequest{
		DatasourceID: dsID, APIID: scopedAPIID, Key: idemKey, Fingerprint: hash.SHA256Hex(fpBytes), LeaseOwner: e.leaseOwner, LeaseTTL: leaseTTL,
	})
	if err != nil {
		if be, ok := berr.AsBastionError(err); ok && be.Code == berr.CodeIdempotencyUncertain {
			e.recordAuditSafe(ctx, principal, "write.idempotency.uncertain", execCtx.APIID, fmt.Sprintf("Blocked replay for uncertain key %s", clientKey))
		}
		return ExecutionOutcome{}, err
	}
	if claim.Status == idempotency.ClaimCompleted {
		var replayed ExecutionOutcome
		if err := json.Unmarshal(claim.ResponseJSON, &replayed); err != nil {
			slog.Warn("corrupt completed idempotency payload", "key", idemKey, "error", err)
			return ExecutionOutcome{}, berr.Internal(berr.CodeIdempotencyUncertain, fmt.Sprintf("Corrupt completed idempotency payload for key %q", clientKey), err)
		}
		if replayed.Metadata == nil {
			replayed.Metadata = map[string]any{}
		}
		replayed.Metadata["replayed"] = true
		replayed.Metadata["affectedRows"] = replayed.RowCount
		e.recordAuditSafe(ctx, principal, "write.idempotency.replayed", execCtx.APIID, fmt.Sprintf("Replayed completed write for key %s", clientKey))
		return replayed, nil
	}
	// Keep the heartbeat running until a terminal state transition, so a slow
	// write (or a slow ticket check) cannot lose its lease to a concurrent retry
	// marking the key UNCERTAIN. stopLease is idempotent and blocks until the
	// heartbeat goroutine exits.
	stopLease := e.startLeaseHeartbeat(ctx, dsID, scopedAPIID, idemKey, leaseTTL)
	defer stopLease()

	ticketID := strings.TrimSpace(execCtx.ApprovalTicketID)
	// Without a ticket the batch threshold is the approved bound. A supplied
	// ticket always authorizes up to its own row limit, even when the estimate
	// is at or below the threshold: row-count estimates are heuristics (SQLite
	// reports 1 row for any WHERE-filtered write), so a caller holding an
	// approved ticket must not be blocked by an underestimate. The executor
	// compares the rows actually changed against this bound and rolls back if
	// the statement overshoots.
	approvedLimit := batchThreshold
	if ticketID == "" && estRows > batchThreshold {
		stopLease()
		_ = e.ledger.Abort(context.Background(), dsID, scopedAPIID, idemKey, berr.CodeWriteApprovalRequired, e.leaseOwner)
		return ExecutionOutcome{}, berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Write affecting estimated %d row(s) exceeds batch threshold (%d) and requires an approval ticket", estRows, batchThreshold), map[string]any{"estimatedRows": estRows, "batchThreshold": batchThreshold})
	}
	if ticketID != "" && e.verifyTicket != nil {
		maxApproved, err := e.verifyTicket(ctx, ticketID, execCtx.APIID, env, estRows)
		if err != nil {
			stopLease()
			_ = e.ledger.Abort(context.Background(), dsID, scopedAPIID, idemKey, berr.CodeWriteApprovalRequired, e.leaseOwner)
			return ExecutionOutcome{}, err
		}
		// The ticket is the authorization bound: never widen its row cap to the
		// (often larger) batch threshold. Ticketless writes use batchThreshold.
		if maxApproved > 0 {
			approvedLimit = maxApproved
		}
	}
	wRes, execErr := e.datasources.ExecuteWrite(ctx, dsID, analysis.DriverSQL, driverArgs, execCtx.TimeoutMs, execCtx.MaxRows, approvedLimit)
	if execErr != nil {
		stopLease()
		if isUncertainWriteError(execErr) {
			_ = e.ledger.MarkUncertain(context.Background(), dsID, scopedAPIID, idemKey, berr.CodeIdempotencyUncertain, e.leaseOwner)
		} else {
			// Definite failure (rolled back / never took effect): release the ticket
			// so a one-time approval is not burned by a failed attempt, then abort
			// the idempotency claim so a retry with the same key can proceed.
			if ticketID != "" && e.store != nil {
				_ = e.store.ReleaseWriteTicket(context.Background(), ticketID)
			}
			_ = e.ledger.Abort(context.Background(), dsID, scopedAPIID, idemKey, berr.CodeExecutionFailed, e.leaseOwner)
		}
		return ExecutionOutcome{}, execErr
	}
	outcome := ExecutionOutcome{
		Rows: wRes.Rows, RowCount: wRes.RowCount, Truncated: wRes.Truncated, DriverSQL: wRes.DriverSQL,
		Metadata: map[string]any{"affectedRows": wRes.RowCount, "idempotencyKey": clientKey, "approvalTicketId": ticketID, "replayed": false},
	}
	if e.onAfterCommit != nil {
		if hookErr := e.onAfterCommit(); hookErr != nil {
			return ExecutionOutcome{}, hookErr
		}
	}
	rawOutcome, err := json.Marshal(outcome)
	if err != nil {
		stopLease()
		_ = e.ledger.MarkUncertain(context.Background(), dsID, scopedAPIID, idemKey, berr.CodeExecutionFailed, e.leaseOwner)
		return ExecutionOutcome{}, err
	}
	stopLease()
	if err := e.ledger.Complete(context.Background(), dsID, scopedAPIID, idemKey, 200, rawOutcome, e.leaseOwner); err != nil {
		_ = e.ledger.MarkUncertain(context.Background(), dsID, scopedAPIID, idemKey, berr.CodeIdempotencyUncertain, e.leaseOwner)
		return ExecutionOutcome{}, berr.Internal(berr.CodeExecutionFailed, "Persist completed write idempotency outcome", err)
	}
	e.recordAuditSafe(ctx, principal, "write.executed", execCtx.APIID, fmt.Sprintf("Executed write for key %s (rows=%d)", clientKey, outcome.RowCount))
	return outcome, nil
}

// startLeaseHeartbeat renews an IN_FLIGHT lease periodically until stop is
// called or the lease is no longer owned by this executor. stop is idempotent
// and blocks until the background goroutine has exited.
func (e *SQLWriteExecutor) startLeaseHeartbeat(ctx context.Context, dsID, apiID, key string, ttl time.Duration) func() {
	if ttl <= 0 {
		ttl = idempotency.DefaultLeaseTTL
	}
	logCtx := context.WithoutCancel(ctx)
	interval := min(max(ttl/3, 20*time.Millisecond), 5*time.Second)
	stopCtx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stopCtx.Done():
				return
			case <-ticker.C:
				callTimeout := min(5*time.Second, ttl)
				callCtx, cancelCall := context.WithTimeout(stopCtx, callTimeout)
				ok, err := e.ledger.Renew(callCtx, dsID, apiID, key, e.leaseOwner, ttl)
				cancelCall()
				if err != nil {
					if stopCtx.Err() != nil {
						return
					}
					slog.DebugContext(logCtx, "idempotency lease renewal failed; retrying on next tick", "key", key, "error", err)
					continue
				}
				if !ok {
					return
				}
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			wg.Wait()
		})
	}
}

// isUncertainWriteError reports whether a failed write may still have taken
// effect. It classifies the underlying driver error instead of matching text:
// only connection loss, timeouts, or an unclassified execution failure are
// treated as uncertain. Explicit rejections (constraint violations, syntax
// errors, policy denials) are definite failures and are not retried.
func isUncertainWriteError(err error) bool {
	if err == nil {
		return false
	}
	if be, ok := berr.AsBastionError(err); ok && be.Code == berr.CodeDatasourceUnavailable {
		// A datasource that could not be opened never sent the statement; an
		// attached cause is diagnostic and must not make the outcome uncertain.
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) || errors.Is(err, driver.ErrBadConn) {
		return true
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		// Class 08: connection exception; 57P0x: server shutdown/crash/cannot connect.
		return strings.HasPrefix(pgErr.Code, "08") || strings.HasPrefix(pgErr.Code, "57P0")
	}
	var myErr *mysql.MySQLError
	if errors.As(err, &myErr) {
		switch myErr.Number {
		case 1047, 1053, 1152, 1153, 1927, 2006, 2013: // server shutdown / lost / killed connection
			return true
		}
		return false
	}
	var liteErr *sqlite.Error
	if errors.As(err, &liteErr) {
		// Code may carry an extended result code; the low byte is the primary.
		switch liteErr.Code() & 0xff {
		case sqlite3.SQLITE_CONSTRAINT, sqlite3.SQLITE_ERROR, sqlite3.SQLITE_MISMATCH, sqlite3.SQLITE_RANGE:
			// The statement was rejected and rolled back: a definite failure.
			return false
		}
		// BUSY, LOCKED, IOERR, FULL and the rest leave the outcome unknown.
		return true
	}
	if be, ok := berr.AsBastionError(err); ok {
		if be.Code == berr.CodeTimeout || be.Code == berr.CodeIdempotencyUncertain {
			return true
		}
		if be.Cause != nil && be.Cause != err {
			return isUncertainWriteError(be.Cause)
		}
		switch be.Code {
		case berr.CodeValidationFailed, berr.CodeSQLRejected, berr.CodeForbidden, berr.CodeNotFound,
			berr.CodeFieldDenied, berr.CodeApprovalStale, berr.CodeCompatibilityBlocked,
			berr.CodeWriteApprovalRequired, berr.CodeRateLimited, berr.CodeDatasourceUnavailable:
			return false
		}
		// Execution failed without a classifiable cause: the statement may have
		// reached the server, so fail closed.
		return true
	}
	// Unknown error from the write path: assume the outcome is unknown.
	return true
}

// recordAuditSafe attributes the event to the calling principal; the lease
// owner (this instance) is only used for internal callers with no identity.
func (e *SQLWriteExecutor) recordAuditSafe(ctx context.Context, principal, action, resourceID, summary string) {
	if e.store == nil {
		return
	}
	actor := principal
	if actor == "" {
		actor = e.leaseOwner
	}
	audit.Record(ctx, e.store, audit.Event{EventID: ids.New("evt_", 16), ActorID: actor, Action: action, ResourceType: "api", ResourceID: resourceID, Summary: summary})
}

// DefaultStoreTicketVerifier is the single write-ticket policy for sql-write
// execution. A ticket must carry the ticket prefix, exist, target the same API
// and environment, be unused and unexpired, be approved by a reviewer, and
// cover the estimated row count; it is then consumed so it authorizes exactly
// one execution.
func DefaultStoreTicketVerifier(st store.Store) WriteTicketVerifier {
	return func(ctx context.Context, ticketID, apiID, env string, estimatedRows int) (int, error) {
		if !strings.HasPrefix(ticketID, store.WriteTicketIDPrefix) {
			return 0, berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Invalid write approval ticket %q", ticketID))
		}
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
		if estimatedRows > t.MaxEstimatedRows {
			return 0, berr.New(berr.CodeWriteApprovalRequired, fmt.Sprintf("Estimated rows (%d) exceed ticket limit (%d)", estimatedRows, t.MaxEstimatedRows))
		}
		if err := st.ConsumeWriteTicket(ctx, ticketID); err != nil {
			return 0, err
		}
		return t.MaxEstimatedRows, nil
	}
}

var ErrSimulatedCrashAfterCommit = errors.New("simulated process crash after business DB COMMIT and before ledger Complete")
