package governance

import (
	"context"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestGovernanceLifecycleAndSecurity(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:gov_test?mode=memory&cache=shared", migrations.FS, kr, []byte("gov-hmac-test-secret-key-012345"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	pol := &policy.Policy{
		Version: "1",
		ADR:     "0030",
		Hash:    "pol_v1",
		Rules: []policy.Rule{
			{ID: "R2", Outcome: "Approval", RequiredRole: "reviewer", RequiredCount: 1},
		},
	}
	gov := NewService(st, pol, Options{AllowSelfApproval: false, EditLockTTL: 2 * time.Minute})
	gov.SetAcceptanceRunner(fakeAcceptanceRunner{})
	smokeCases := []AcceptanceCase{{Name: "smoke"}}

	author1 := &store.AccountRecord{ID: "author-1", Name: "Author One", Kind: "human", Roles: []string{rbac.RoleDeveloper}, Status: "active"}
	author2 := &store.AccountRecord{ID: "author-2", Name: "Author Two", Kind: "human", Roles: []string{rbac.RoleDeveloper}, Status: "active"}
	reviewer := &store.AccountRecord{ID: "rev-1", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"}

	def1 := contract.APIDefinition{
		API: contract.APIMeta{ID: "orders_v", Name: "Orders V1", Kind: contract.KindSQLRead, Method: "GET", Path: "/svc/orders_v", DataSource: "ds1"},
		SQL: "SELECT id FROM orders",
	}
	if _, _, err := gov.SaveAPIDraft(ctx, author1, ViaHTTP, "orders_v", def1, smokeCases); err != nil {
		t.Fatalf("SaveAPIDraft: %v", err)
	}

	// Edit lock contention and non-holder release blocked
	if _, err := gov.AcquireEditLock(ctx, author1, "orders_v"); err != nil {
		t.Fatalf("AcquireEditLock author1: %v", err)
	}
	if _, err := gov.AcquireEditLock(ctx, author2, "orders_v"); err == nil {
		t.Fatalf("expected edit lock contention error for author2")
	}
	if err := gov.ReleaseEditLock(ctx, author2, "orders_v"); err == nil {
		t.Fatalf("expected non-holder developer release to be rejected")
	}

	// Propose candidate 1
	c1, _, err := gov.ProposeCandidate(ctx, author1, ViaHTTP, "orders_v", "prod", def1, nil)
	if err != nil {
		t.Fatalf("ProposeCandidate c1: %v", err)
	}
	// Propose candidate 2 (concurrent stale test)
	c2, _, err := gov.ProposeCandidate(ctx, author1, ViaHTTP, "orders_v", "prod", def1, nil)
	if err != nil {
		t.Fatalf("ProposeCandidate c2: %v", err)
	}

	// MCP author is permanently forbidden from approve/activate/rollback
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaMCPAuthor, c1.ID, "Approved", "lgtm"); err == nil {
		t.Fatalf("expected ViaMCPAuthor approve to fail")
	}
	if _, err := gov.ActivateCandidate(ctx, reviewer, ViaMCPAuthor, c1.ID); err == nil {
		t.Fatalf("expected ViaMCPAuthor activate to fail")
	}
	if _, err := gov.RollbackRelease(ctx, reviewer, ViaMCPAuthor, "orders_v", "prod", 1); err == nil {
		t.Fatalf("expected ViaMCPAuthor rollback to fail")
	}

	// Separation of duties: proposer with reviewer role still cannot self-approve
	selfReviewer := &store.AccountRecord{ID: author1.ID, Name: author1.Name, Kind: "human", Roles: []string{rbac.RoleDeveloper, rbac.RoleReviewer}, Status: "active"}
	if _, err := gov.ApproveCandidate(ctx, selfReviewer, ViaHTTP, c1.ID, "Approved", "self"); err == nil {
		t.Fatalf("expected self-approval rejection")
	}

	// Human reviewer approves both c1 and c2, activates c1, then c2 becomes stale
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaHTTP, c1.ID, "Approved", "ok"); err != nil {
		t.Fatalf("ApproveCandidate c1: %v", err)
	}
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaHTTP, c2.ID, "Approved", "ok"); err != nil {
		t.Fatalf("ApproveCandidate c2: %v", err)
	}
	rel1, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, c1.ID)
	if err != nil || rel1.ReleaseNo != 1 {
		t.Fatalf("ActivateCandidate c1 = (%+v, %v), want v1", rel1, err)
	}
	if _, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, c2.ID); err == nil {
		t.Fatalf("expected stale baseReleaseNo rejection for c2")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeApprovalStale {
		t.Fatalf("want %s, got %v", berr.CodeApprovalStale, err)
	}

	// Candidate proposed before policy reload fails policy check on activation
	def2 := def1
	def2.SQL = "SELECT id, status FROM orders"
	c3, _, err := gov.ProposeCandidate(ctx, author1, ViaHTTP, "orders_v", "prod", def2, nil)
	if err != nil {
		t.Fatalf("ProposeCandidate c3: %v", err)
	}
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaHTTP, c3.ID, "Approved", "ok"); err != nil {
		t.Fatalf("ApproveCandidate c3: %v", err)
	}
	gov.ReloadPolicy(&policy.Policy{Version: "2", ADR: "0030", Hash: "pol_v2", Rules: pol.Rules})
	if _, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, c3.ID); err == nil {
		t.Fatalf("expected policy hash drift to block activation")
	}

	// Activate fresh v2 after re-proposing under pol_v2, then rollback to v1 -> produces v3 with v1 SQL
	c4, _, err := gov.ProposeCandidate(ctx, author1, ViaHTTP, "orders_v", "prod", def2, nil)
	if err != nil {
		t.Fatalf("ProposeCandidate c4: %v", err)
	}
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaHTTP, c4.ID, "Approved", "ok"); err != nil {
		t.Fatalf("ApproveCandidate c4: %v", err)
	}
	rel2, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, c4.ID)
	if err != nil || rel2.ReleaseNo != 2 {
		t.Fatalf("ActivateCandidate c4 = (%+v, %v), want v2", rel2, err)
	}
	rel3, err := gov.RollbackRelease(ctx, reviewer, ViaHTTP, "orders_v", "prod", 1)
	if err != nil || rel3.ReleaseNo != 3 || rel3.DefinitionHash != rel1.DefinitionHash {
		t.Fatalf("RollbackRelease = (%+v, %v), want v3 matching v1 hash %s", rel3, err, rel1.DefinitionHash)
	}
}

func TestGovernanceAccessRequestWorkflow(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:gov_access_req?mode=memory&cache=shared", migrations.FS, kr, []byte("gov-hmac-test-secret-key-012345"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	gov := NewService(st, &policy.Policy{Version: "1", ADR: "0031", Hash: "p1"}, Options{AllowSelfApproval: false})
	gov.SetAcceptanceRunner(fakeAcceptanceRunner{})
	author := &store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}
	viewer := &store.AccountRecord{ID: "viewer-1", Name: "Viewer", Kind: "human", Roles: []string{rbac.RoleViewer}, Status: "active"}
	reviewer := &store.AccountRecord{ID: "rev-1", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"}

	def := contract.APIDefinition{
		API: contract.APIMeta{ID: "cust_api", Name: "Customers", Kind: contract.KindSQLRead, Method: "GET", Path: "/crm/cust", DataSource: "ds1"},
		SQL: "SELECT id, email FROM customers",
		Fields: []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "email", Type: "TEXT", Permission: contract.FieldMasked, Mask: "email"},
			{Name: "secret", Type: "TEXT", Permission: contract.FieldDenied},
		},
	}
	cand, _, err := gov.ProposeCandidate(ctx, author, ViaHTTP, "cust_api", "prod", def, []AcceptanceCase{{Name: "smoke"}})
	if err != nil {
		t.Fatalf("ProposeCandidate: %v", err)
	}
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaHTTP, cand.ID, "Approved", "ok"); err != nil {
		t.Fatalf("ApproveCandidate: %v", err)
	}
	if _, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, cand.ID); err != nil {
		t.Fatalf("ActivateCandidate: %v", err)
	}
	if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "c1", Name: "Agent", Kind: "agent", Status: "active"}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}

	// Denied field cannot be requested
	if _, err := gov.SubmitAccessRequest(ctx, viewer, "c1", "cust_api", "prod", []string{"id", "secret"}, 60, "want secret"); err == nil {
		t.Fatalf("expected Denied field request rejection")
	}

	// Viewer submits valid request
	req, err := gov.SubmitAccessRequest(ctx, viewer, "c1", "cust_api", "prod", []string{"id", "email"}, 60, "Need masked customer emails")
	if err != nil || req.State != "PENDING" {
		t.Fatalf("SubmitAccessRequest = (%+v, %v)", req, err)
	}

	// SoD: requester cannot self-approve even with reviewer role
	selfRev := &store.AccountRecord{ID: viewer.ID, Name: viewer.Name, Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"}
	if _, _, err := gov.ReviewAccessRequest(ctx, selfRev, ViaHTTP, req.ID, "Approved", "self"); err == nil {
		t.Fatalf("expected self-approval rejection")
	}

	// MCP author is permanently forbidden from reviewing access requests
	if _, _, err := gov.ReviewAccessRequest(ctx, reviewer, ViaMCPAuthor, req.ID, "Approved", "mcp"); err == nil {
		t.Fatalf("expected ViaMCPAuthor review rejection")
	}

	// Human reviewer approves -> auto-creates access binding
	updated, binding, err := gov.ReviewAccessRequest(ctx, reviewer, ViaHTTP, req.ID, "Approved", "lgtm")
	if err != nil || updated.State != "APPROVED" || binding == nil || binding.RateLimitPerMin != 60 || len(binding.AllowedFields) != 2 {
		t.Fatalf("ReviewAccessRequest approve = (%+v, %+v, %v)", updated, binding, err)
	}
	if err := st.VerifyAuditChain(ctx); err != nil {
		t.Fatalf("VerifyAuditChain failed: %v", err)
	}
}

type fakeAcceptanceRunner struct{}

func (fakeAcceptanceRunner) InvokeHTTP(context.Context, string, *contract.CapabilityIR, map[string]any, []string, *store.AccountRecord, bool) (int, map[string]any, error) {
	return 200, map[string]any{"data": []any{}}, nil
}

func (fakeAcceptanceRunner) InvokeMCP(context.Context, string, *contract.CapabilityIR, map[string]any, []string, *store.AccountRecord, bool) (bool, map[string]any, error) {
	return false, map[string]any{"data": []any{}}, nil
}

func TestCandidateAcceptanceSnapshotAndZeroCaseGate(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:gov_accept_snapshot?mode=memory&cache=shared", migrations.FS, kr, []byte("gov-hmac-test-secret-key-012345"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()
	gov := NewService(st, &policy.Policy{Version: "1", ADR: "0031", Hash: "p1"}, Options{})
	gov.SetAcceptanceRunner(fakeAcceptanceRunner{})
	author := &store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}
	reviewer := &store.AccountRecord{ID: "rev-1", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"}
	def := contract.APIDefinition{
		API: contract.APIMeta{ID: "snap_api", Name: "Snapshot", Kind: contract.KindSQLRead, Method: "GET", Path: "/svc/snap", DataSource: "ds1"},
		SQL: "SELECT id FROM orders",
	}

	cand, risk, err := gov.ProposeCandidate(ctx, author, ViaHTTP, "snap_api", "prod", def, []AcceptanceCase{{Name: "smoke"}})
	if err != nil {
		t.Fatalf("ProposeCandidate: %v", err)
	}
	if risk.Acceptance == nil || !risk.Acceptance.Passed {
		t.Fatalf("expected snapshotted acceptance to pass, got %+v", risk.Acceptance)
	}

	// Editing the API-level cases later must not change what this candidate runs.
	apiRec, err := st.GetAPI(ctx, "snap_api")
	if err != nil || apiRec == nil {
		t.Fatalf("GetAPI: %v", err)
	}
	apiRec.AcceptanceCases = `[{"name":"later","expectOk":false}]`
	if err := st.UpsertAPI(ctx, *apiRec); err != nil {
		t.Fatalf("UpsertAPI: %v", err)
	}
	if _, rep, err := gov.RunCandidateAcceptance(ctx, author, cand.ID); err != nil || !rep.Passed {
		t.Fatalf("RunCandidateAcceptance must use the candidate snapshot, got (%+v, %v)", rep, err)
	}

	// A candidate with no cases is not "passing" and cannot be activated.
	def2 := def
	def2.API.ID, def2.API.Path = "empty_api", "/svc/empty"
	cand2, risk2, err := gov.ProposeCandidate(ctx, author, ViaHTTP, "empty_api", "prod", def2, nil)
	if err != nil {
		t.Fatalf("ProposeCandidate empty: %v", err)
	}
	if risk2.Acceptance == nil || risk2.Acceptance.Passed || risk2.Acceptance.Error == "" {
		t.Fatalf("zero acceptance cases must report a failure, got %+v", risk2.Acceptance)
	}
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaHTTP, cand2.ID, "Approved", "ok"); err != nil {
		t.Fatalf("ApproveCandidate: %v", err)
	}
	if _, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, cand2.ID); err == nil {
		t.Fatalf("expected activation to be blocked without passing acceptance")
	} else if be, ok := berr.AsBastionError(err); !ok || be.Code != berr.CodeAcceptanceFailed {
		t.Fatalf("want %s, got %v", berr.CodeAcceptanceFailed, err)
	}
}
