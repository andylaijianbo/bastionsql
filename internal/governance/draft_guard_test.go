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

func newDraftGuardService(t *testing.T) *Service {
	t.Helper()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(context.Background(), "file:"+t.Name()+"?mode=memory&cache=shared", migrations.FS, kr, []byte("gov-hmac-test-secret-key-012345"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	gov := NewService(st, &policy.Policy{Version: "1", Hash: "draft-guard"}, Options{EditLockTTL: time.Minute})
	gov.SetAcceptanceRunner(fakeAcceptanceRunner{})
	return gov
}

func readDefinition(id, sql string) contract.APIDefinition {
	return contract.APIDefinition{
		API: contract.APIMeta{ID: id, Name: id, Kind: contract.KindSQLRead, Method: "GET", Path: "/svc/" + id, DataSource: "missing-ds"},
		SQL: sql,
	}
}

func requireBastionCode(t *testing.T, err error, want string) {
	t.Helper()
	be, ok := berr.AsBastionError(err)
	if !ok || be.Code != want {
		t.Fatalf("want %s, got %v", want, err)
	}
}

func TestDraftSaveRejectsUnsafeSQL(t *testing.T) {
	ctx := context.Background()
	gov := newDraftGuardService(t)
	author := &store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}

	cases := map[string]string{
		"write on read capability": "DELETE FROM customers",
		"multi statement":          "SELECT id FROM orders; DROP TABLE orders",
		"ddl":                      "CREATE TABLE pwned (id int)",
	}
	for name, sql := range cases {
		t.Run(name, func(t *testing.T) {
			_, _, err := gov.SaveAPIDraft(ctx, author, ViaHTTP, "guarded", readDefinition("guarded", sql), nil)
			requireBastionCode(t, err, berr.CodeSQLRejected)
		})
	}

	if _, _, err := gov.SaveAPIDraft(ctx, author, ViaHTTP, "safe", readDefinition("safe", "SELECT id FROM orders"), nil); err != nil {
		t.Fatalf("read-only draft rejected: %v", err)
	}
	// A half-written statement is still savable so authors can keep a draft;
	// once the datasource is known, proposing it is refused until it parses.
	if _, _, err := gov.SaveAPIDraft(ctx, author, ViaHTTP, "wip", readDefinition("wip", "SELECT id FROM"), nil); err != nil {
		t.Fatalf("work-in-progress draft rejected: %v", err)
	}
	if err := gov.store.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds-sqlite", Name: "sqlite", Dialect: "sqlite", Environment: "dev"}, store.DatasourceConnection{ConnectionString: ":memory:"}); err != nil {
		t.Fatal(err)
	}
	wip := readDefinition("wip", "SELECT id FROM")
	wip.API.DataSource = "ds-sqlite"
	if _, _, err := gov.ProposeCandidate(ctx, author, ViaHTTP, "wip", "dev", wip, nil); err == nil {
		t.Fatalf("expected unparseable SQL to be refused at propose")
	} else {
		requireBastionCode(t, err, berr.CodeSQLRejected)
	}
}

func TestProposeRejectsUnsafeSQL(t *testing.T) {
	ctx := context.Background()
	gov := newDraftGuardService(t)
	author := &store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}
	_, _, err := gov.ProposeCandidate(ctx, author, ViaHTTP, "guarded", "dev", readDefinition("guarded", "DELETE FROM customers"), nil)
	requireBastionCode(t, err, berr.CodeSQLRejected)
}

func TestReviewerCanRunCandidateAcceptance(t *testing.T) {
	ctx := context.Background()
	gov := newDraftGuardService(t)
	author := &store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}
	reviewer := &store.AccountRecord{ID: "rev-1", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"}
	def := readDefinition("review-me", "SELECT id FROM orders")
	cand, _, err := gov.ProposeCandidate(ctx, author, ViaHTTP, "review-me", "dev", def, nil)
	if err != nil {
		t.Fatalf("ProposeCandidate: %v", err)
	}
	if _, _, err := gov.RunCandidateAcceptance(ctx, reviewer, cand.ID); err != nil {
		t.Fatalf("reviewer acceptance rejected: %v", err)
	}
}

func TestEditLockReleaseOwnership(t *testing.T) {
	ctx := context.Background()
	gov := newDraftGuardService(t)
	author := &store.AccountRecord{ID: "author-1", Name: "Author", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"}
	other := &store.AccountRecord{ID: "dev-1", Name: "Developer", Kind: "human", Roles: []string{rbac.RoleDeveloper}, Status: "active"}
	reviewer := &store.AccountRecord{ID: "rev-1", Name: "Reviewer", Kind: "human", Roles: []string{rbac.RoleReviewer}, Status: "active"}
	viewer := &store.AccountRecord{ID: "view-1", Name: "Viewer", Kind: "human", Roles: []string{rbac.RoleViewer}, Status: "active"}
	apiAdmin := &store.AccountRecord{ID: "apiadmin-1", Name: "API Admin", Kind: "human", Roles: []string{rbac.RoleAPIAdmin}, Status: "active"}
	const apiID = "locked-api"

	if _, _, err := gov.SaveAPIDraft(ctx, author, ViaHTTP, apiID, readDefinition(apiID, "SELECT id FROM orders"), nil); err != nil {
		t.Fatalf("SaveAPIDraft: %v", err)
	}

	// No lock to release is reported, not silently acknowledged.
	requireBastionCode(t, gov.ReleaseEditLock(ctx, author, apiID), berr.CodeNotFound)

	// A caller without api:edit cannot touch the lock at all.
	requireBastionCode(t, gov.ReleaseEditLock(ctx, viewer, apiID), berr.CodeForbidden)

	if _, err := gov.AcquireEditLock(ctx, author, apiID); err != nil {
		t.Fatalf("AcquireEditLock: %v", err)
	}
	// Reviewers hold no edit permission, so they cannot drop an author's lock.
	requireBastionCode(t, gov.ReleaseEditLock(ctx, reviewer, apiID), berr.CodeForbidden)
	// A developer with api:edit still cannot take the lock away from its holder.
	requireBastionCode(t, gov.ReleaseEditLock(ctx, other, apiID), berr.CodeLockHeld)
	// The holder releases it normally.
	if err := gov.ReleaseEditLock(ctx, author, apiID); err != nil {
		t.Fatalf("holder release: %v", err)
	}
	if lock, err := gov.store.GetEditLock(ctx, apiID); err != nil || lock != nil {
		t.Fatalf("lock still present after release: %+v %v", lock, err)
	}

	// An API admin may break a stuck lock held by someone else.
	if _, err := gov.AcquireEditLock(ctx, author, apiID); err != nil {
		t.Fatalf("AcquireEditLock again: %v", err)
	}
	if err := gov.ReleaseEditLock(ctx, apiAdmin, apiID); err != nil {
		t.Fatalf("admin force release: %v", err)
	}
	if lock, err := gov.store.GetEditLock(ctx, apiID); err != nil || lock != nil {
		t.Fatalf("admin force release left the lock in place: %+v %v", lock, err)
	}
}
