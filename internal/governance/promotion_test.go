package governance

import (
	"context"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func workbenchService(t *testing.T) (*Service, *sqlite.Store) {
	t.Helper()
	key, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(context.Background(), "file:"+t.Name()+"?mode=memory&cache=shared", migrations.FS, key, []byte("gov-hmac-test-secret-key-012345"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	gov := NewService(st, &policy.Policy{Version: "1", Hash: "test-policy"}, Options{})
	gov.SetAcceptanceRunner(fakeAcceptanceRunner{})
	return gov, st
}

func workbenchAccount(id, role, team string) *store.AccountRecord {
	return &store.AccountRecord{ID: id, Kind: "human", Roles: []string{role}, Team: team, Status: "active"}
}

func TestPromotionFreezesSelectedReleaseAndAcceptanceCases(t *testing.T) {
	ctx := context.Background()
	gov, st := workbenchService(t)
	author := workbenchAccount("author", rbac.RoleDeveloper, "commerce")
	reviewer := workbenchAccount("reviewer", rbac.RolePlatformAdmin, "commerce")
	viewer := workbenchAccount("reader", rbac.RoleViewer, "commerce")
	const id = "orders"
	for _, env := range []string{"dev", "prod"} {
		err := st.UpsertDatasource(ctx, store.DatasourceRecord{ID: "db-" + env, Name: env, Dialect: "sqlite", Environment: env}, store.DatasourceConnection{ConnectionString: ":memory:"})
		if err != nil {
			t.Fatal(err)
		}
	}
	source := contract.APIDefinition{API: contract.APIMeta{ID: id, Name: id, Kind: contract.KindSQLRead, Method: "GET", Path: "/orders", DataSource: "db-dev"}, SQL: "SELECT 7 AS id",
		Fields: []contract.FieldDef{{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed}}}
	if _, _, err := gov.SaveAPIDraft(ctx, author, ViaHTTP, id, source, []AcceptanceCase{{Name: "original"}}); err != nil {
		t.Fatal(err)
	}
	publish := func(env string, n int, def contract.APIDefinition) string {
		t.Helper()
		raw, err := json.Marshal(def)
		if err != nil {
			t.Fatal(err)
		}
		h, err := hash.DefinitionHash(def)
		if err != nil {
			t.Fatal(err)
		}
		if err = st.CreateRelease(ctx, store.ReleaseRecord{APIID: id, Environment: env, ReleaseNo: n, DefinitionJSON: raw, DefinitionHash: h, CreatedBy: author.ID}); err != nil {
			t.Fatal(err)
		}
		return h
	}
	sourceHash := publish("dev", 7, source)
	later := source
	later.SQL, later.Fields = "SELECT 8 AS other", []contract.FieldDef{{Name: "other", Type: "INTEGER", Permission: contract.FieldAllowed}}
	publish("dev", 8, later)
	prod := source
	prod.API.DataSource, prod.SQL = "db-prod", "SELECT 2 AS id"
	publish("prod", 2, prod)
	example := SandboxCase{Environment: "dev", ReleaseNo: 7, Name: "sandbox", ForbiddenFields: []string{"private_column"}}
	if err := gov.SaveSandboxCase(ctx, viewer, id, example); err == nil {
		t.Fatal("viewer saved an acceptance case")
	}
	if err := gov.SaveSandboxCase(ctx, author, id, example); err != nil {
		t.Fatal(err)
	}
	if err := gov.SaveSandboxCase(ctx, author, id, example); err == nil {
		t.Fatal("duplicate case accepted")
	}
	unsafe := example
	unsafe.Name, unsafe.Params = "credential", map[string]any{"key": "Bearer example"}
	if err := gov.SaveSandboxCase(ctx, author, id, unsafe); err == nil {
		t.Fatal("credential accepted")
	}
	if _, _, err := gov.SaveAPIDraft(ctx, author, ViaHTTP, id, later, nil); err != nil {
		t.Fatal(err)
	}
	base := 2
	req := PromotionRequest{SourceEnvironment: "dev", ReleaseNo: 7, BaseReleaseNo: &base, TargetDataSource: "db-prod"}
	if _, _, err := gov.PromoteToProduction(ctx, viewer, id, req); err == nil {
		t.Fatal("viewer promoted a release")
	}
	for _, change := range []func(*PromotionRequest){
		func(r *PromotionRequest) { r.TargetDataSource = "db-dev" },
		func(r *PromotionRequest) { stale := 1; r.BaseReleaseNo = &stale },
		func(r *PromotionRequest) { r.ReleaseNo = 42 },
	} {
		bad := req
		change(&bad)
		if _, _, err := gov.PromoteToProduction(ctx, author, id, bad); err == nil {
			t.Fatalf("accepted invalid promotion %+v", bad)
		}
	}
	cand, risk, err := gov.PromoteToProduction(ctx, author, id, req)
	if err != nil {
		t.Fatal(err)
	}
	if risk.Source == nil || risk.Source.DefinitionHash != sourceHash || risk.Source.ReleaseNo != 7 || risk.Source.Environment != "dev" || risk.Source.TargetDataSource != "db-prod" {
		t.Fatalf("wrong provenance: %+v", risk.Source)
	}
	if cand.Environment != "prod" || cand.BaseReleaseNo != base || risk.Acceptance == nil || !risk.Acceptance.Passed || len(risk.Acceptance.Cases) != 2 {
		t.Fatalf("wrong target or acceptance: %+v", risk)
	}
	if _, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, cand.ID); err == nil {
		t.Fatal("unreviewed promotion activated")
	}
	later.SQL = "SELECT 9 AS other"
	if _, _, err := gov.SaveAPIDraft(ctx, author, ViaHTTP, id, later, []AcceptanceCase{{Name: "subsequent"}}); err != nil {
		t.Fatal(err)
	}
	_, rerun, err := gov.RunCandidateAcceptance(ctx, author, cand.ID)
	if err != nil || !rerun.Passed || len(rerun.Cases) != 2 || rerun.Cases[0].Name != "original" || rerun.Cases[1].Name != "sandbox" {
		t.Fatalf("frozen checks: %+v, %v", rerun, err)
	}
	active, err := st.GetActiveRelease(ctx, id, "prod")
	if err != nil || active.ReleaseNo != base {
		t.Fatalf("production changed before approval: %+v, %v", active, err)
	}
	if _, err := gov.ApproveCandidate(ctx, reviewer, ViaHTTP, cand.ID, "Approved", "verified"); err != nil {
		t.Fatal(err)
	}
	rel, err := gov.ActivateCandidate(ctx, reviewer, ViaHTTP, cand.ID)
	if err != nil {
		t.Fatal(err)
	}
	var result contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &result); err != nil {
		t.Fatal(err)
	}
	if rel.ReleaseNo != 3 || result.SQL != source.SQL || result.API.DataSource != "db-prod" || len(result.Fields) != 1 || result.Fields[0].Name != "id" {
		t.Fatalf("incorrect promoted definition: %+v", result)
	}
}

func TestRenewalIsTeamScopedAndPreservesCurrentGrant(t *testing.T) {
	ctx := context.Background()
	gov, st := workbenchService(t)
	user := workbenchAccount("user", rbac.RoleViewer, "sales")
	reviewer := workbenchAccount("reviewer", rbac.RoleReviewer, "platform")
	for _, team := range []string{"sales", "finance"} {
		if err := st.UpsertConsumer(ctx, store.ConsumerRecord{ID: team, Name: team, Kind: "service", Team: team, Status: "active"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.UpsertAPI(ctx, store.APIRecord{ID: "orders", Name: "Orders", AcceptanceCases: "[]"}); err != nil {
		t.Fatal(err)
	}
	exp := time.Now().UTC().Truncate(time.Second).Add(24 * time.Hour)
	grant := store.AccessBindingRecord{ID: "binding", ConsumerID: "sales", APIID: "orders", Environment: "dev", AllowedFields: []string{"id", "status"}, RateLimitPerMin: 50, ExpiresAt: &exp, ApprovedBy: "admin"}
	if err := st.UpsertBinding(ctx, grant); err != nil {
		t.Fatal(err)
	}
	later := exp.Add(30 * 24 * time.Hour)
	if _, err := gov.RequestRenewal(ctx, user, "finance", "orders", "dev", later); err == nil {
		t.Fatal("cross-team renewal accepted")
	}
	req, err := gov.RequestRenewal(ctx, user, "sales", "orders", "dev", later)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gov.RequestRenewal(ctx, user, "sales", "orders", "dev", later); err == nil {
		t.Fatal("duplicate pending renewal")
	}
	apps, err := gov.MyApplications(ctx, user, "dev")
	if err != nil || len(apps) != 1 || apps[0].ID != "sales" || len(apps[0].Bindings) != 1 || len(apps[0].Requests) != 1 {
		t.Fatalf("wrong visible application scope: %+v, %v", apps, err)
	}
	grant.AllowedFields, grant.RateLimitPerMin = []string{"id"}, 7
	if err := st.UpsertBinding(ctx, grant); err != nil {
		t.Fatal(err)
	}
	_, renewed, err := gov.ReviewAccessRequest(ctx, reviewer, ViaHTTP, req.ID, "Approved", "extend")
	if err != nil {
		t.Fatal(err)
	}
	if renewed == nil || renewed.ID != grant.ID || renewed.ExpiresAt == nil || !renewed.ExpiresAt.Equal(later) || !slices.Equal(renewed.AllowedFields, grant.AllowedFields) || renewed.RateLimitPerMin != 7 {
		t.Fatalf("renewal modified scope or quota: %+v", renewed)
	}
}
