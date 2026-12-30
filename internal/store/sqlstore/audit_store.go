package sqlstore

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
)

func (s *Store) SignBundle(_ context.Context, payload []byte) (string, error) {
	if len(payload) == 0 {
		return "", berr.New(berr.CodeValidationFailed, "snapshot payload is required")
	}
	return "hmac-sha256:" + hash.HMACSHA256Hex(s.snapSignKey, payload), nil
}

func (s *Store) VerifyBundle(_ context.Context, payload []byte, signature string) error {
	if len(payload) == 0 || signature == "" {
		return berr.New(berr.CodeValidationFailed, "snapshot payload and signature are required")
	}
	expected, err := s.SignBundle(context.Background(), payload)
	if err != nil {
		return err
	}
	if !hash.ConstantTimeEqual(expected, signature) {
		return berr.New(berr.CodeValidationFailed, "snapshot signature verification failed")
	}
	return nil
}

type pendingAudit struct {
	ev      audit.Event
	metaObj any
	hasMeta bool
}

// auditTx buffers audit rows until commit so business DML and row locks finish
// before acquiring the cluster-wide AuditLock, preventing AB-BA deadlocks and
// reusing a single tip query across batch loops.
// It intentionally does not embed *sql.Tx so callers cannot call Commit() directly.
type auditTx struct {
	store    *Store
	raw      *sql.Tx
	locked   bool
	hasTip   bool
	lastSeq  int64
	prevHash string
	pending  []pendingAudit
}

func (a *auditTx) rawTx() *sql.Tx { return a.raw }

func (a *auditTx) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	return a.raw.QueryRowContext(ctx, query, args...)
}

func (a *auditTx) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return a.raw.QueryContext(ctx, query, args...)
}

func (a *auditTx) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return a.raw.ExecContext(ctx, query, args...)
}

func (a *auditTx) Rollback() error { return a.raw.Rollback() }

func (s *Store) beginAuditTx(ctx context.Context) (*auditTx, error) {
	tx, err := s.dialect.BeginWriteTx(ctx, s.db)
	if err != nil {
		return nil, err
	}
	return &auditTx{store: s, raw: tx}, nil
}

func (a *auditTx) ensureAuditLock(ctx context.Context) error {
	if a.locked {
		return nil
	}
	if err := a.store.dialect.AuditLock(ctx, a.raw); err != nil {
		return err
	}
	a.locked = true
	return nil
}

func (a *auditTx) loadTip(ctx context.Context) error {
	if a.hasTip {
		return nil
	}
	var lastSeq int64
	var prevHash string
	if err := a.raw.QueryRowContext(ctx, `SELECT seq, event_hash FROM audit_events ORDER BY seq DESC LIMIT 1`).Scan(&lastSeq, &prevHash); errors.Is(err, sql.ErrNoRows) {
		lastSeq, prevHash = 0, audit.GenesisHash
	} else if err != nil {
		return err
	}
	a.lastSeq, a.prevHash, a.hasTip = lastSeq, prevHash, true
	return nil
}

func (a *auditTx) queueAuditChange(actor, action, kind, id, summary string, details map[string]any) error {
	meta, err := json.Marshal(details)
	if err != nil {
		return err
	}
	var metaObj any
	if details != nil {
		metaObj = details
	}
	a.pending = append(a.pending, pendingAudit{
		ev: audit.Event{
			ActorID:      actor,
			Action:       action,
			ResourceType: kind,
			ResourceID:   id,
			Summary:      summary,
			MetadataJSON: string(meta),
		},
		metaObj: metaObj,
		hasMeta: true,
	})
	return nil
}

func (a *auditTx) appendAuditNow(ctx context.Context, ev audit.Event, metaObj any, hasMeta bool) (audit.Event, error) {
	if err := a.ensureAuditLock(ctx); err != nil {
		return ev, err
	}
	if err := a.loadTip(ctx); err != nil {
		return ev, err
	}
	if ev.EventID == "" {
		ev.EventID = ids.New("evt_", 16)
	}
	if !hasMeta {
		if ev.MetadataJSON == "" {
			ev.MetadataJSON = "{}"
		} else {
			var compact bytes.Buffer
			if json.Compact(&compact, []byte(ev.MetadataJSON)) == nil {
				ev.MetadataJSON = compact.String()
			}
		}
	}
	ev.Seq, ev.PrevHash = a.lastSeq+1, a.prevHash
	if ev.CreatedAt == "" {
		ev.CreatedAt = time.Now().UTC().Format(audit.TimestampFormat)
	} else if ts, err := time.Parse(time.RFC3339Nano, ev.CreatedAt); err == nil {
		ev.CreatedAt = ts.UTC().Format(audit.TimestampFormat)
	}
	var err error
	if hasMeta {
		ev.EventHash, err = audit.ComputeEventHashWithMeta(ev, metaObj, a.store.hmacKey)
	} else {
		ev.EventHash, err = audit.ComputeEventHash(ev, a.store.hmacKey)
	}
	if err != nil {
		return ev, err
	}
	if _, err := a.raw.ExecContext(ctx, a.store.q(`INSERT INTO audit_events (seq, event_id, actor_id, action, resource_type, resource_id, summary, metadata_json, prev_hash, event_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, `+a.store.jsonCast("?")+`, ?, ?, ?)`),
		ev.Seq, ev.EventID, ev.ActorID, ev.Action, ev.ResourceType, ev.ResourceID, ev.Summary, ev.MetadataJSON, ev.PrevHash, ev.EventHash, ev.CreatedAt); err != nil {
		return ev, err
	}
	a.lastSeq, a.prevHash = ev.Seq, ev.EventHash
	return ev, nil
}

func (a *auditTx) commit(ctx context.Context) error {
	for _, p := range a.pending {
		if _, err := a.appendAuditNow(ctx, p.ev, p.metaObj, p.hasMeta); err != nil {
			return err
		}
	}
	a.pending = nil
	return a.raw.Commit()
}

func (s *Store) AppendAudit(ctx context.Context, ev audit.Event) (audit.Event, error) {
	// Hash computation decodes one JSON value; without json.Valid, trailing
	// tokens like {"a":1}{"tampered":true} or invalid text would be stored on
	// SQLite but excluded from the HMAC hash (or fail insert on PG jsonb).
	if ev.MetadataJSON != "" && !json.Valid([]byte(ev.MetadataJSON)) {
		return ev, berr.New(berr.CodeValidationFailed, "Audit metadata must be a single valid JSON value")
	}
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return ev, err
	}
	defer tx.Rollback()
	ev, err = tx.appendAuditNow(ctx, ev, nil, false)
	if err != nil {
		return ev, err
	}
	return ev, tx.commit(ctx)
}

func (s *Store) auditCols() string {
	return `seq, event_id, actor_id, action, resource_type, resource_id, summary, ` + s.textCast("metadata_json") + `, prev_hash, event_hash, created_at`
}
func scanAudit(r rowScanner) (audit.Event, error) {
	var ev audit.Event
	var ts flexTime
	err := r.Scan(&ev.Seq, &ev.EventID, &ev.ActorID, &ev.Action, &ev.ResourceType, &ev.ResourceID, &ev.Summary, &ev.MetadataJSON, &ev.PrevHash, &ev.EventHash, &ts)
	if ts.Valid {
		ev.CreatedAt = ts.T.UTC().Format(audit.TimestampFormat)
	}
	return ev, err
}
func (s *Store) GetAuditEvent(ctx context.Context, seq int64) (*audit.Event, error) {
	return queryOne(ctx, s.ro(), s.q(`SELECT `+s.auditCols()+` FROM audit_events WHERE seq = ?`), scanAudit, seq)
}

func (s *Store) ListResourceAudit(ctx context.Context, kind, resourceID, action string, limit int) ([]audit.Event, error) {
	q := "SELECT " + s.auditCols() + " FROM audit_events WHERE resource_type=? AND resource_id=? AND action=? ORDER BY seq DESC LIMIT ?"
	return queryAll(ctx, s.ro(), s.q(q), scanAudit, kind, resourceID, action, limit)
}

func (s *Store) ListAuditEvents(ctx context.Context, limit int) ([]audit.Event, error) {
	q := `SELECT ` + s.auditCols() + ` FROM audit_events`
	if limit > 0 {
		return queryAll(ctx, s.ro(), s.q(q+` ORDER BY seq DESC LIMIT ?`), scanAudit, limit)
	}
	return queryAll(ctx, s.ro(), q+` ORDER BY seq ASC`, scanAudit)
}
func (s *Store) ListAuditEventsBefore(ctx context.Context, beforeSeq int64, limit int) ([]audit.Event, error) {
	if beforeSeq <= 0 {
		return s.ListAuditEvents(ctx, limit)
	}
	q := `SELECT ` + s.auditCols() + ` FROM audit_events WHERE seq < ? ORDER BY seq DESC LIMIT ?`
	return queryAll(ctx, s.ro(), s.q(q), scanAudit, beforeSeq, limit)
}
func (s *Store) VerifyAuditChain(ctx context.Context) error {
	return s.verifyAuditFrom(ctx, 0, audit.GenesisHash)
}
func (s *Store) VerifyAuditChainFast(ctx context.Context) error {
	s.auditMu.Lock()
	clean, fromSeq, fromHash := s.verifiedClean, s.verifiedSeq, s.verifiedHash
	s.auditMu.Unlock()
	if clean && fromSeq > 0 && s.verifyAuditFrom(ctx, fromSeq, fromHash) == nil {
		return nil
	}
	return s.VerifyAuditChain(ctx)
}
func (s *Store) verifyAuditFrom(ctx context.Context, afterSeq int64, prevHash string) error {
	rows, err := s.ro().QueryContext(ctx, s.q(`SELECT `+s.auditCols()+` FROM audit_events WHERE seq > ? ORDER BY seq ASC`), afterSeq)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	expSeq, expPrev := afterSeq+1, prevHash
	for rows.Next() {
		ev, err := scanAudit(rows)
		if err != nil {
			return err
		}
		if ev.Seq != expSeq || ev.PrevHash != expPrev {
			s.setAuditWatermark(0, "", false)
			return fmt.Errorf("audit chain sequence/prevHash mismatch at seq %d", ev.Seq)
		}
		if expHash, err := audit.ComputeEventHash(ev, s.hmacKey); err != nil || !hash.ConstantTimeEqual(ev.EventHash, expHash) {
			s.setAuditWatermark(0, "", false)
			return fmt.Errorf("audit chain tamper detected at seq %d", ev.Seq)
		}
		expSeq, expPrev = expSeq+1, ev.EventHash
	}
	if err := rows.Err(); err != nil {
		return err
	}
	s.setAuditWatermark(expSeq-1, expPrev, true)
	return nil
}
func (s *Store) setAuditWatermark(seq int64, h string, clean bool) {
	s.auditMu.Lock()
	s.verifiedSeq, s.verifiedHash, s.verifiedClean = seq, h, clean
	s.auditMu.Unlock()
}

func (s *Store) revokeByID(ctx context.Context, table, kind, action, id, actor string) error {
	tx, err := s.beginAuditTx(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var revoked flexTime
	if err := tx.QueryRowContext(ctx, s.q("SELECT revoked_at FROM "+table+" WHERE id=?"), id).Scan(&revoked); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return store.ErrNotFound
		}
		return err
	}
	if revoked.Valid {
		return nil
	}
	if _, err = tx.ExecContext(ctx, s.q("UPDATE "+table+" SET revoked_at=? WHERE id=?"), s.timeArg(time.Now()), id); err != nil {
		return err
	}
	if err = tx.queueAuditChange(actor, action, kind, id, "Credential revoked", nil); err != nil {
		return err
	}
	if err = tx.commit(ctx); err != nil {
		return err
	}
	s.bump(ctx, action, "", "", id)
	return nil
}

func (s *Store) deleteByID(ctx context.Context, table, evType, id string) error {
	res, err := s.db.ExecContext(ctx, s.q(`DELETE FROM `+table+` WHERE id = ?`), id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return store.ErrNotFound
	}
	s.bump(ctx, evType, "", "", id)
	return nil
}

// Reconcile business rows, including older records, independently of chain verification.
// Seed releases without a governance candidate are outside the publication workflow.
func (s *Store) MissingGovernanceAudit(ctx context.Context) ([]store.MissingAudit, error) {
	// Actions, resource IDs (store.ReleaseRef as api@env#vN) and the rollback
	// marker come from store/audit_actions.go, which the writers also use.
	q := `WITH changes(kind,action,resource) AS (
 SELECT 'release', CASE WHEN candidate_id LIKE '` + store.RollbackCandidatePrefix + `%' THEN '` + store.AuditReleaseRolledBack + `' ELSE '` + store.AuditReleaseActivated + `' END,
 api_id || '@' || environment || '#v' || CAST(release_no AS TEXT)
 FROM releases r WHERE candidate_id LIKE '` + store.RollbackCandidatePrefix + `%' OR EXISTS (SELECT 1 FROM candidates c WHERE c.id=r.candidate_id)
 UNION ALL SELECT 'access_request', CASE state WHEN '` + store.AccessRequestApproved + `' THEN '` + store.AuditAccessRequestDecided(store.AccessRequestApproved) + `' ELSE '` + store.AuditAccessRequestDecided(store.AccessRequestRejected) + `' END, id
 FROM access_requests WHERE state IN ('` + store.AccessRequestApproved + `','` + store.AccessRequestRejected + `')
 UNION ALL SELECT 'candidate','` + store.AuditCandidateProposed + `',id FROM candidates
 UNION ALL SELECT 'approval', 'candidate.review', id FROM approvals
 UNION ALL SELECT 'binding','` + store.AuditBindingRevoked + `',id FROM access_bindings WHERE revoked_at IS NOT NULL
 UNION ALL SELECT 'grant_review','` + store.AuditGrantReviewed + `',id FROM grant_reviews
 UNION ALL SELECT 'author_token','` + store.AuditTokenRevoked + `',id FROM author_tokens WHERE revoked_at IS NOT NULL
 UNION ALL SELECT 'consumer_credential','` + store.AuditCredentialRevoked + `',id FROM consumer_credentials WHERE revoked_at IS NOT NULL)
 SELECT action,resource FROM changes c WHERE NOT EXISTS (
 SELECT 1 FROM audit_events e WHERE e.resource_type=c.kind AND e.resource_id=c.resource AND
 (e.action=c.action OR (c.kind='approval' AND e.action IN ('` + store.AuditCandidateReviewed(store.CandidateApproved) + `','` + store.AuditCandidateReviewed(store.CandidateProposed) + `','` + store.AuditCandidateReviewed(store.CandidateRejected) + `'))))
 ORDER BY action,resource`
	return queryAll(ctx, s.db, q, func(r rowScanner) (store.MissingAudit, error) {
		var m store.MissingAudit
		err := r.Scan(&m.Action, &m.Resource)
		return m, err
	})
}
