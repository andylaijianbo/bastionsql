package bundle

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func TestBundleExportImportRoundTrip(t *testing.T) {
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	src, err := sqlite.NewStore(ctx, "file:bundle_src?mode=memory&cache=shared", migrations.FS, kr, []byte("hmac-secret-key-for-bundle-test"))
	if err != nil {
		t.Fatalf("open src store: %v", err)
	}
	defer func() { _ = src.Close() }()

	def := contract.APIDefinition{
		API: contract.APIMeta{ID: "orders_list", Name: "Orders", Kind: contract.KindSQLRead, Method: "GET", Path: "/svc/orders", DataSource: "ds1"},
		SQL: "SELECT id, amount FROM orders WHERE status = :status",
		Params: []params.ParamDef{
			{Name: "status", Type: "STRING", Source: "QUERY", Default: "paid"},
		},
		Fields: []contract.FieldDef{
			{Name: "id", Type: "INTEGER", Permission: contract.FieldAllowed},
			{Name: "amount", Type: "NUMBER", Permission: contract.FieldAllowed},
		},
	}
	defJSON, _ := json.Marshal(def)
	defHash, _ := hash.DefinitionHash(def)

	if err := src.UpsertDatasource(ctx, store.DatasourceRecord{ID: "ds1", Name: "Main", Dialect: "sqlite", Environment: "prod", Status: "healthy"}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	if err := src.UpsertAPI(ctx, store.APIRecord{ID: "orders_list", Name: "Orders", OwnerID: "admin", ActiveReleaseNo: 1}); err != nil {
		t.Fatalf("UpsertAPI: %v", err)
	}
	if err := src.CreateRelease(ctx, store.ReleaseRecord{APIID: "orders_list", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defJSON, DefinitionHash: defHash, CreatedBy: "admin"}); err != nil {
		t.Fatalf("CreateRelease: %v", err)
	}
	if err := src.UpsertConsumer(ctx, store.ConsumerRecord{ID: "c1", Name: "Agent", Kind: "agent", Status: "active"}); err != nil {
		t.Fatalf("UpsertConsumer: %v", err)
	}
	if err := src.UpsertBinding(ctx, store.AccessBindingRecord{ID: "b1", ConsumerID: "c1", APIID: "orders_list", Environment: "prod", AllowedFields: []string{"id", "amount"}, RateLimitPerMin: 60, ApprovedBy: "admin"}); err != nil {
		t.Fatalf("UpsertBinding: %v", err)
	}
	if err := src.UpsertComponent(ctx, store.ComponentRecord{ID: "comp_mask_b1", Kind: "mask_profile", Name: "Bundle Mask", SpecJSON: json.RawMessage(`{"fields":[{"name":"email","permission":"Masked","mask":"email"}]}`), CreatedBy: "admin"}); err != nil {
		t.Fatalf("UpsertComponent: %v", err)
	}
	if err := src.UpsertRole(ctx, store.RoleRecord{ID: "auditor_b1", Name: "Bundle Auditor", Permissions: []string{"api:read"}, CreatedBy: "admin"}); err != nil {
		t.Fatalf("UpsertRole: %v", err)
	}

	snap, err := Export(ctx, src)
	if err != nil {
		t.Fatalf("Export: %v", err)
	}
	if snap.Signature == nil || snap.Signature.Value == "" {
		t.Fatalf("expected export to sign the bundle")
	}
	// Indented JSON and json.RawMessage whitespace must not change the payload.
	rawSnap, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		t.Fatalf("marshal snapshot: %v", err)
	}
	var reparsed SnapshotBundle
	if err := json.Unmarshal(rawSnap, &reparsed); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	wantPayload, _ := snap.SigningPayload()
	gotPayload, _ := reparsed.SigningPayload()
	if !bytes.Equal(wantPayload, gotPayload) {
		t.Fatalf("signing payload changed after JSON round trip")
	}

	dst, err := sqlite.NewStore(ctx, "file:bundle_dst?mode=memory&cache=shared", migrations.FS, kr, []byte("hmac-secret-key-for-bundle-test"))
	if err != nil {
		t.Fatalf("open dst store: %v", err)
	}
	defer func() { _ = dst.Close() }()

	sum1, err := Import(ctx, dst, "admin", snap)
	if err != nil {
		t.Fatalf("Import(1): %v", err)
	}
	if !sum1.OK || sum1.ImportedAPIs != 1 || sum1.ImportedReleases != 1 || sum1.ImportedConsumers != 1 || sum1.ImportedBindings != 1 || sum1.ImportedComponents != 1 || sum1.ImportedRoles != 1 {
		t.Fatalf("unexpected ImportSummary(1): %+v", sum1)
	}
	if comp, err := dst.GetComponent(ctx, "comp_mask_b1"); err != nil || comp == nil {
		t.Fatalf("expected imported component comp_mask_b1, got (%+v, %v)", comp, err)
	}
	if roles, err := dst.ListRoles(ctx); err != nil || len(roles) != 1 || roles[0].ID != "auditor_b1" {
		t.Fatalf("expected imported role auditor_b1, got (%+v, %v)", roles, err)
	}
	// Re-importing the exact same bundle must be idempotent without creating duplicate releases.
	sum2, err := Import(ctx, dst, "admin", snap)
	if err != nil {
		t.Fatalf("Import(2): %v", err)
	}
	if sum2.ImportedReleases != 0 || sum2.SkippedReleases != 1 {
		t.Fatalf("expected 0 new and 1 skipped release on idempotent re-import, got %+v", sum2)
	}
	if rels, err := dst.ListReleases(ctx, "orders_list", "prod"); err != nil || len(rels) != 1 {
		t.Fatalf("expected 1 release after idempotent re-import, got len=%d err=%v", len(rels), err)
	}
}

func TestBundleImportSecurityAndRedaction(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:bundle_sec?mode=memory&cache=shared", migrations.FS, kr, []byte("hmac-secret-key-for-bundle-sec!!"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = st.Close() }()

	// 1. Export must redact upstream headers
	upDef := contract.APIDefinition{
		API: contract.APIMeta{
			ID: "up_api", Name: "Upstream", Kind: contract.KindHTTPUpstream, Method: "GET", Path: "/up",
			Upstream: &contract.UpstreamConfig{URL: "https://api.example.com/v1", Headers: map[string]string{"Authorization": "Bearer super-secret-key"}},
		},
	}
	upBytes, _ := json.Marshal(upDef)
	upHash, _ := hash.DefinitionHash(upDef)
	_ = st.UpsertAPI(ctx, store.APIRecord{ID: "up_api", Name: "Upstream", ActiveReleaseNo: 1})
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "up_api", ReleaseNo: 1, Environment: "prod", DefinitionJSON: upBytes, DefinitionHash: upHash, CreatedBy: "admin"})
	snap, err := Export(ctx, st)
	if err != nil || len(snap.Releases) != 1 {
		t.Fatalf("Export: %v", err)
	}
	if body := string(snap.Releases[0].DefinitionJSON); !strings.Contains(body, "[REDACTED]") || strings.Contains(body, "super-secret-key") {
		t.Fatalf("expected upstream header secret redacted in export, got: %s", body)
	}

	bad := signBundle(t, ctx, st, &SnapshotBundle{
		Version:   "bastionsql/v1",
		Consumers: []store.ConsumerRecord{{ID: "bad-ip", AllowedCIDRs: []string{"10.0.0.0/8", "bad network"}}},
	})
	if _, err := Import(ctx, st, "admin", bad); err == nil || !strings.Contains(err.Error(), "Invalid CIDR or IP address \"bad network\" in consumer allowlist") {
		t.Fatalf("expected snapshot-specific validation message, got %v", err)
	}

	// 2. Import rejects overwriting built-in roles
	if _, err := Import(ctx, st, "admin", signBundle(t, ctx, st, &SnapshotBundle{
		Version: "bastionsql/v1",
		Roles:   []store.RoleRecord{{ID: "reviewer", Name: "Escalated", Permissions: []string{"iam:manage"}}},
	})); err == nil {
		t.Fatalf("expected built-in role overwrite in snapshot import to be rejected")
	}

	// 3. Import rejects unknown permission keys
	if _, err := Import(ctx, st, "admin", signBundle(t, ctx, st, &SnapshotBundle{
		Version: "bastionsql/v1",
		Roles:   []store.RoleRecord{{ID: "custom_x", Name: "X", Permissions: []string{"root:all"}}},
	})); err == nil {
		t.Fatalf("expected unknown permission key in snapshot import to be rejected")
	}

	// 4. Import rejects short tampered definitionHash (<16 chars bypass)
	if _, err := Import(ctx, st, "admin", signBundle(t, ctx, st, &SnapshotBundle{
		Version:  "bastionsql/v1",
		Releases: []store.ReleaseRecord{{APIID: "up_api", ReleaseNo: 2, Environment: "prod", DefinitionJSON: upBytes, DefinitionHash: "shortbad"}},
	})); err == nil {
		t.Fatalf("expected short tampered definitionHash to be rejected")
	}

	// 5. Import rejects unsigned and tampered snapshots.
	if _, err := Import(ctx, st, "admin", &SnapshotBundle{Version: "bastionsql/v1"}); err == nil {
		t.Fatalf("expected unsigned snapshot to be rejected")
	}
	tampered := signBundle(t, ctx, st, &SnapshotBundle{Version: "bastionsql/v1"})
	tampered.Consumers = []store.ConsumerRecord{{ID: "injected", Name: "Injected", Kind: "agent", Status: "active"}}
	if _, err := Import(ctx, st, "admin", tampered); err == nil {
		t.Fatalf("expected tampered signed snapshot to be rejected")
	}
}

func signBundle(t *testing.T, ctx context.Context, st store.Store, b *SnapshotBundle) *SnapshotBundle {
	t.Helper()
	payload, err := b.SigningPayload()
	if err != nil {
		t.Fatalf("signing payload: %v", err)
	}
	sig, err := st.SignBundle(ctx, payload)
	if err != nil {
		t.Fatalf("SignBundle: %v", err)
	}
	b.Signature = &BundleSignature{Algorithm: "hmac-sha256", KeyID: "snapshot-v1", Value: sig}
	return b
}
