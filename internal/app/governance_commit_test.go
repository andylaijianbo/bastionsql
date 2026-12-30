package app_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"sync"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// Fail a single write in the real database. All other statements still run normally.
func rejectGovernanceWrite(t *testing.T, rt *app.App, table, operation string) {
	t.Helper()
	db := rt.Store.(interface{ DB() *sql.DB }).DB()
	sqlText := "CREATE TRIGGER reject_write BEFORE " + operation + " ON " + table + " BEGIN SELECT RAISE(ABORT,'injected write failure'); END"
	cleanup := "DROP TRIGGER reject_write"
	if rt.Store.Dialect() == "postgresql" {
		if _, err := db.Exec("CREATE OR REPLACE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected write failure'; END $$"); err != nil {
			t.Fatal(err)
		}
		sqlText = "CREATE TRIGGER reject_write BEFORE " + operation + " ON " + table + " FOR EACH ROW EXECUTE FUNCTION reject_write()"
		cleanup += " ON " + table
	}
	if _, err := db.Exec(sqlText); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := db.Exec(cleanup); err != nil {
			t.Error(err)
		}
	})
}

func TestIndividualGovernanceCommits(t *testing.T) {
	testWorkbenchStores(t, func(t *testing.T, rt *app.App) {
		ctx := context.Background()
		getAccount := func(id string) *store.AccountRecord {
			a, err := rt.Store.GetAccount(ctx, id)
			if err != nil || a == nil {
				t.Fatalf("account %s: %v", id, err)
			}
			return a
		}
		author, reviewer, admin := getAccount("author"), getAccount("reviewer"), getAccount("admin")
		const apiID = "commerce-orders"
		base, err := rt.Store.GetActiveRelease(ctx, apiID, "prod")
		if err != nil {
			t.Fatal(err)
		}
		var def contract.APIDefinition
		if err := json.Unmarshal(base.DefinitionJSON, &def); err != nil {
			t.Fatal(err)
		}
		cand, risk, err := rt.Governance.ProposeCandidate(ctx, author, governance.ViaHTTP, apiID, "prod", def, nil)
		if err != nil || risk.Acceptance == nil || !risk.Acceptance.Passed {
			t.Fatalf("propose: %v %+v", err, risk)
		}
		if _, err = rt.Governance.ApproveCandidate(ctx, reviewer, governance.ViaHTTP, cand.ID, "approve", "verified"); err != nil {
			t.Fatal(err)
		}
		if _, err = rt.Governance.AcquireEditLock(ctx, author, apiID); err != nil {
			t.Fatal(err)
		}
		activate := func() (*store.ReleaseRecord, error) {
			return rt.Governance.ActivateCandidate(ctx, admin, governance.ViaHTTP, cand.ID)
		}
		audits := func() int {
			rows, err := rt.Store.ListAuditEvents(ctx, 0)
			if err != nil {
				t.Fatal(err)
			}
			return len(rows)
		}
		before := audits()
		for _, step := range []struct{ table, op string }{{"candidates", "UPDATE"}, {"releases", "INSERT"}, {"apis", "UPDATE"}, {"audit_events", "INSERT"}, {"edit_locks", "DELETE"}} {
			t.Run("activation_"+step.table, func(t *testing.T) {
				rejectGovernanceWrite(t, rt, step.table, step.op)
				if _, err := activate(); err == nil {
					t.Fatal("expected injected failure")
				}
				c, err := rt.Store.GetCandidate(ctx, cand.ID)
				if err != nil || c.State != "APPROVED" {
					t.Fatalf("candidate after failure: %+v %v", c, err)
				}
				r, err := rt.Store.GetActiveRelease(ctx, apiID, "prod")
				if err != nil || r.ReleaseNo != base.ReleaseNo {
					t.Fatalf("active release after failure: %+v %v", r, err)
				}
				a, err := rt.Store.GetAPI(ctx, apiID)
				if err != nil || a.ActiveReleaseNo != base.ReleaseNo || audits() != before {
					t.Fatal("partial release or audit")
				}
			})
		}
		for range 2 {
			rel, err := activate()
			if err != nil || rel.ReleaseNo != base.ReleaseNo+1 || rel.CandidateID != cand.ID {
				t.Fatalf("activation retry: %+v %v", rel, err)
			}
		}
		if audits() != before+1 {
			t.Fatal("activation must have exactly one audit event")
		}
		appID := "transaction-reader"
		if err := rt.Store.UpsertConsumer(ctx, store.ConsumerRecord{ID: appID, Name: appID, Kind: "service", Team: author.Team, Status: "active"}); err != nil {
			t.Fatal(err)
		}
		req, err := rt.Governance.SubmitAccessRequest(ctx, author, appID, apiID, "prod", []string{"order_no"}, 40, "test")
		if err != nil {
			t.Fatal(err)
		}
		decide := func(actor *store.AccountRecord, decision string) (*store.AccessRequestRecord, *store.AccessBindingRecord, error) {
			return rt.Governance.ReviewAccessRequest(ctx, actor, governance.ViaHTTP, req.ID, decision, "reviewed")
		}
		before = audits()
		for _, step := range []struct{ table, op string }{{"access_bindings", "INSERT"}, {"access_requests", "UPDATE"}, {"audit_events", "INSERT"}} {
			t.Run("decision_"+step.table, func(t *testing.T) {
				rejectGovernanceWrite(t, rt, step.table, step.op)
				if _, _, err := decide(reviewer, "approve"); err == nil {
					t.Fatal("expected injected failure")
				}
				r, err := rt.Store.GetAccessRequest(ctx, req.ID)
				if err != nil || r.State != "PENDING" {
					t.Fatalf("request after failure: %+v %v", r, err)
				}
				b, err := rt.Store.GetBinding(ctx, appID, apiID, "prod")
				if err != nil || b != nil || audits() != before {
					t.Fatal("partial grant or audit")
				}
			})
		}
		var wg sync.WaitGroup
		errs := make([]error, 2)
		for i, actor := range []*store.AccountRecord{admin, reviewer} {
			wg.Add(1)
			go func() { defer wg.Done(); _, _, errs[i] = decide(actor, "approve") }()
		}
		wg.Wait()
		if (errs[0] == nil) == (errs[1] == nil) {
			t.Fatalf("concurrent decisions: %v", errs)
		}
		decided, err := rt.Store.GetAccessRequest(ctx, req.ID)
		if err != nil {
			t.Fatal(err)
		}
		winner := getAccount(decided.ReviewedBy)
		again, b, err := decide(winner, "approve")
		if err != nil || b == nil || again.BindingID != b.ID || b.ID != decided.BindingID || audits() != before+1 {
			t.Fatalf("access retry: %+v %+v %v", again, b, err)
		}
		if _, _, err := decide(winner, "reject"); err == nil {
			t.Fatal("a prior approval cannot be replaced")
		}
		missing, err := rt.Store.MissingGovernanceAudit(ctx)
		if err != nil || len(missing) != 0 {
			t.Fatalf("unaccounted changes: %+v %v", missing, err)
		}
		if err := rt.Store.VerifyAuditChain(ctx); err != nil {
			t.Fatal(err)
		}
	})
}
