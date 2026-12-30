package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance/policy"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpcontrol"
	"github.com/go-chi/chi/v5"
)

func runCLI(t *testing.T, args ...string) (string, error) {
	t.Helper()
	cmd := NewRootCmd(app.Assets{})
	var out, errBuf bytes.Buffer
	cmd.SetOut(&out)
	cmd.SetErr(&errBuf)
	cmd.SetArgs(args)
	err := cmd.Execute()
	return out.String() + errBuf.String(), err
}

func TestCLIOfflineLint(t *testing.T) {
	dir := t.TempDir()
	goodFile := filepath.Join(dir, "orders.yaml")
	goodYAML := `api:
  id: cli-orders
  name: CLI Orders
  kind: sql-read
  method: GET
  path: /commerce/cli-orders
  toolset: commerce
  limits:
    timeoutMs: 3000
    maxRows: 50
sql: SELECT id, status FROM orders WHERE status = :status
params:
  - name: status
    type: STRING
    source: QUERY
    required: false
fields:
  - name: id
    type: INTEGER
    permission: Allowed
  - name: status
    type: TEXT
    permission: Allowed
`
	if err := os.WriteFile(goodFile, []byte(goodYAML), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	out, err := runCLI(t, "api", "lint", goodFile, "--dialect", "sqlite")
	if err != nil {
		t.Fatalf("expected valid lint, got err=%v out=%s", err, out)
	}
	if !strings.Contains(out, "LINT PASS: cli-orders") {
		t.Fatalf("unexpected lint output: %s", out)
	}

	badFile := filepath.Join(dir, "bad.json")
	badJSON := `{"api":{"id":"bad-sql","name":"Bad","kind":"sql-read","method":"GET","path":"/bad"},"sql":"SELECT * FROM orders FOR UPDATE"}`
	if err := os.WriteFile(badFile, []byte(badJSON), 0o600); err != nil {
		t.Fatalf("WriteFile bad: %v", err)
	}
	if _, err := runCLI(t, "api", "lint", badFile, "--dialect", "postgresql"); err == nil {
		t.Fatalf("expected FOR UPDATE in sql-read to fail offline lint")
	}
}

func TestCLIPlatformLiveCommands(t *testing.T) {
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:cli_live_test?mode=memory&cache=shared", migrations.FS, kr, []byte("cli-hmac-test-secret-01234567890"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "admin", Name: "Admin", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active"})
	adminTok := "bsql_a_cli_admin_token_123456789"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_cli", AccountID: "admin", Name: "cli", Prefix: adminTok[:12], TokenHash: hash.SHA256Hex([]byte(adminTok))})
	_ = st.UpsertAPI(ctx, store.APIRecord{ID: "demo_api", Name: "Demo API", ActiveReleaseNo: 1})
	defBytes := []byte(`{"api":{"id":"demo_api","name":"Demo API","kind":"sql-read","method":"GET","path":"/demo/orders","toolset":"commerce"},"sql":"SELECT 1"}`)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "demo_api", ReleaseNo: 1, Environment: "prod", DefinitionJSON: defBytes, DefinitionHash: hash.SHA256Hex(defBytes), CreatedBy: "admin"})
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_cli", Name: "CLI Bot", Kind: "agent", Status: "active"})
	rawKey := "bsql_c_cli_bot_secret_1234567890"
	_ = st.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cred_cli", ConsumerID: "cons_cli", Name: "bot", Prefix: rawKey[:12], SecretHash: hash.SHA256Hex([]byte(rawKey))})
	_ = st.UpsertBinding(ctx, store.AccessBindingRecord{ID: "bind_cli", ConsumerID: "cons_cli", APIID: "demo_api", Environment: "prod", RateLimitPerMin: 60, ApprovedBy: "admin"})

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0031", Hash: "p1"}, governance.Options{})
	h := httpcontrol.NewHandler(st, gov, nil, nil, nil)
	disp := governance.NewWebhookDispatcher(st, nil, nil)
	defer disp.Close()
	h.SetWebhookDispatcher(disp)
	r := chi.NewRouter()
	h.Mount(r)
	srv := httptest.NewServer(r)
	defer srv.Close()

	cfgPath := filepath.Join(t.TempDir(), "config.json")
	t.Setenv("BASTION_CONFIG", cfgPath)

	if out, err := runCLI(t, "login", "--server", srv.URL, "--token", adminTok); err != nil {
		t.Fatalf("login failed: %v out=%s", err, out)
	}
	if out, err := runCLI(t, "whoami"); err != nil || !strings.Contains(out, "platform-admin") || !strings.Contains(out, "api:edit") {
		t.Fatalf("whoami failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "api", "cache", "purge", "demo_api"); err != nil || !strings.Contains(out, "demo_api") {
		t.Fatalf("api cache purge failed: err=%v out=%s", err, out)
	}

	compFile := filepath.Join(t.TempDir(), "comp.json")
	_ = os.WriteFile(compFile, []byte(`{"id":"comp_cli_guard","kind":"guardrail_profile","name":"CLI Guard","spec":{"limits":{"maxRows":25,"timeoutMs":2000}}}`), 0o600)
	if out, err := runCLI(t, "component", "apply", "-f", compFile); err != nil || !strings.Contains(out, "comp_cli_guard") {
		t.Fatalf("component apply failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "component", "ls"); err != nil || !strings.Contains(out, "comp_cli_guard") {
		t.Fatalf("component ls failed: err=%v out=%s", err, out)
	}
	t.Run("project plan converges after explicit null spec", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "empty.json")
		if err := os.WriteFile(path, []byte(`{"id":"empty_spec","name":"Empty","kind":"row_scope","spec":null}`), 0600); err != nil {
			t.Fatal(err)
		}
		c, err := readComponent(path)
		if err != nil {
			t.Fatal(err)
		}
		client := newAPIClient(&cliOpts{Server: srv.URL, Token: adminTok})
		items := []projectResource{{Kind: "component", ID: c.ID, component: c}}
		if err := client.applyResources(ctx, items); err != nil {
			t.Fatal(err)
		}
		if err := client.planResources(ctx, items); err != nil {
			t.Fatal(err)
		}
		if items[0].Status != "UNCHANGED" {
			t.Fatalf("plan after apply: %s %v", items[0].Status, items[0].Changes)
		}
	})
	if out, err := runCLI(t, "user", "create", "--id", "eng1", "--name", "Engineer One", "--roles", "author"); err != nil || !strings.Contains(out, "eng1") {
		t.Fatalf("user create failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "user", "ls"); err != nil || !strings.Contains(out, "eng1") {
		t.Fatalf("user ls failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "role", "create", "--id", "auditor_cli", "--name", "CLI Auditor", "--permissions", "api:read"); err != nil || !strings.Contains(out, "auditor_cli") {
		t.Fatalf("role create failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "role", "ls"); err != nil || !strings.Contains(out, "auditor_cli") {
		t.Fatalf("role ls failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "catalog", "ls"); err != nil || !strings.Contains(out, "demo_api") {
		t.Fatalf("catalog ls failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "catalog", "request-access", "--consumer", "cons_cli", "--api", "demo_api", "--env", "prod", "--rate", "45"); err != nil || !strings.Contains(out, "PENDING") {
		t.Fatalf("catalog request-access failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "ls"); err != nil || !strings.Contains(out, "cons_cli") {
		t.Fatalf("consumer ls failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "key", "revoke", "cred_cli"); err != nil || !strings.Contains(out, "cred_cli") {
		t.Fatalf("consumer key revoke failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "binding", "revoke", "bind_cli"); err != nil || !strings.Contains(out, "bind_cli") {
		t.Fatalf("consumer binding revoke failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "create", "--id", "cons_cidr", "--name", "CIDR Bot", "--cidrs", "10.0.0.0/8,127.0.0.1/32"); err != nil || !strings.Contains(out, "cons_cidr") {
		t.Fatalf("consumer create --cidrs failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "ls"); err != nil || !strings.Contains(out, "10.0.0.0/8,127.0.0.1/32") {
		t.Fatalf("consumer ls missing CIDRs: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "disable", "cons_cidr"); err != nil || !strings.Contains(out, "status=disabled") {
		t.Fatalf("consumer disable failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "enable", "cons_cidr"); err != nil || !strings.Contains(out, "status=active") {
		t.Fatalf("consumer enable failed: err=%v out=%s", err, out)
	}

	var gotSig string
	whRecv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSig = r.Header.Get("X-Bastion-Signature-256")
		w.WriteHeader(http.StatusAccepted)
	}))
	defer whRecv.Close()

	if out, err := runCLI(t, "webhook", "create", "--id", "wh_cli", "--name", "CLI Hook", "--url", whRecv.URL, "--events", "release.activated", "--secret", "s3cr3t"); err != nil || !strings.Contains(out, "wh_cli") {
		t.Fatalf("webhook create failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "webhook", "ls"); err != nil || !strings.Contains(out, "wh_cli") {
		t.Fatalf("webhook ls failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "webhook", "test", "wh_cli"); err != nil || !strings.Contains(out, "delivered=true") || gotSig == "" {
		t.Fatalf("webhook test failed: err=%v out=%s sig=%s", err, out, gotSig)
	}
	if out, err := runCLI(t, "webhook", "delete", "wh_cli"); err != nil || !strings.Contains(out, "wh_cli") {
		t.Fatalf("webhook delete failed: err=%v out=%s", err, out)
	}
	if _, err := runCLI(t, "logout"); err != nil {
		t.Fatalf("logout failed: %v", err)
	}
}

func TestCLIVersionInitAndDiff(t *testing.T) {
	// 1. version command
	if out, err := runCLI(t, "version", "-o", "json"); err != nil || !strings.Contains(out, "goVersion") {
		t.Fatalf("version command failed: err=%v out=%s", err, out)
	}

	// 2. init scaffolds GitOps project whose starter contract passes offline api lint
	projDir := filepath.Join(t.TempDir(), "my-apis")
	if out, err := runCLI(t, "init", projDir); err != nil || !strings.Contains(out, "orders.yaml") {
		t.Fatalf("init failed: err=%v out=%s", err, out)
	}
	ordersPath := filepath.Join(projDir, "apis", "orders.yaml")
	if out, err := runCLI(t, "api", "lint", ordersPath, "--dialect", "sqlite"); err != nil || !strings.Contains(out, "LINT PASS: starter-orders") {
		t.Fatalf("starter orders.yaml failed api lint: err=%v out=%s", err, out)
	}

	// 3. api diff detects NEW, UNCHANGED, CHANGED, and obeys --exit-code
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	st, err := sqlite.NewStore(ctx, "file:cli_diff_test?mode=memory&cache=shared", migrations.FS, kr, []byte("cli-diff-test-hmac-secret-012345"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "admin", Name: "Admin", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active"})
	adminTok := "bsql_a_cli_diff_admin_123456789"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_diff", AccountID: "admin", Name: "cli", Prefix: adminTok[:12], TokenHash: hash.SHA256Hex([]byte(adminTok))})

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0031", Hash: "p1"}, governance.Options{})
	h := httpcontrol.NewHandler(st, gov, nil, nil, nil)
	disp := governance.NewWebhookDispatcher(st, nil, nil)
	defer disp.Close()
	h.SetWebhookDispatcher(disp)
	r := chi.NewRouter()
	h.Mount(r)
	srv := httptest.NewServer(r)
	defer srv.Close()

	cfgPath := filepath.Join(t.TempDir(), "config.json")
	t.Setenv("BASTION_CONFIG", cfgPath)
	if _, err := runCLI(t, "login", "--server", srv.URL, "--token", adminTok); err != nil {
		t.Fatalf("login failed: %v", err)
	}

	// Missing API -> NEW + --exit-code fails
	if out, err := runCLI(t, "api", "diff", "-f", ordersPath, "--env", "prod", "--exit-code"); err == nil || !strings.Contains(out, "NEW") {
		t.Fatalf("expected NEW drift with non-zero exit-code, got err=%v out=%s", err, out)
	}

	// Apply & propose? Even simpler: seed identical active release -> UNCHANGED
	def, err := loadAPIDefinitionFile(ordersPath)
	if err != nil {
		t.Fatalf("loadAPIDefinitionFile: %v", err)
	}
	_ = st.UpsertAPI(ctx, store.APIRecord{ID: def.API.ID, Name: def.API.Name, ActiveReleaseNo: 1})
	relBytes, _ := json.Marshal(def)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: def.API.ID, ReleaseNo: 1, Environment: "prod", DefinitionJSON: relBytes, DefinitionHash: hash.SHA256Hex(relBytes), CreatedBy: "admin"})

	if out, err := runCLI(t, "api", "diff", "-f", ordersPath, "--env", "prod", "--exit-code"); err != nil || !strings.Contains(out, "UNCHANGED") {
		t.Fatalf("expected UNCHANGED diff, got err=%v out=%s", err, out)
	}

	// Modify local SQL -> CHANGED + --exit-code fails
	origYAML, _ := os.ReadFile(ordersPath)
	_ = os.WriteFile(ordersPath, []byte(strings.ReplaceAll(string(origYAML), "total_cents, region FROM orders", "total_cents FROM orders")), 0o600)
	if out, err := runCLI(t, "api", "diff", "-f", ordersPath, "--env", "prod", "--exit-code"); err == nil || !strings.Contains(out, "CHANGED") || !strings.Contains(out, "sql") {
		t.Fatalf("expected CHANGED sql drift with non-zero exit-code, got err=%v out=%s", err, out)
	}
}

func TestCLIWave3SubcommandsFixesAndBackup(t *testing.T) {
	// Snapshot export/import runs in separate CLI invocations, so the signing
	// key must be stable across processes.
	t.Setenv("BASTION_MASTER_KEY", "cli-wave3-master-key-0123456789abcdef")
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	dbDir := t.TempDir()
	dbPath := filepath.Join(dbDir, "meta.db")
	st, err := sqlite.NewStore(ctx, dbPath, migrations.FS, kr, []byte("cli-wave3-hmac-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer func() { _ = st.Close() }()

	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "admin", Name: "Admin", Kind: "human", Roles: []string{rbac.RolePlatformAdmin}, Status: "active"})
	_ = st.UpsertAccount(ctx, store.AccountRecord{ID: "author1", Name: "Author One", Kind: "human", Roles: []string{rbac.RoleAuthor}, Status: "active"})
	adminTok := "bsql_a_wave3_admin_token_1234567"
	authorTok := "bsql_a_wave3_author_token_123456"
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_w3_admin", AccountID: "admin", Name: "cli", Prefix: adminTok[:12], TokenHash: hash.SHA256Hex([]byte(adminTok))})
	_ = st.CreateAuthorToken(ctx, store.AuthorTokenRecord{ID: "atok_w3_author", AccountID: "author1", Name: "author", Prefix: authorTok[:12], TokenHash: hash.SHA256Hex([]byte(authorTok))})

	// Seed api_multi with prod v3 first, then dev v1 so `api propose --env dev` must choose dev v1 (not prod v3).
	_ = st.UpsertAPI(ctx, store.APIRecord{ID: "api_multi", Name: "Multi Env API", ActiveReleaseNo: 3})
	prodDef := []byte(`{"api":{"id":"api_multi","name":"Prod Env V3","kind":"sql-read","method":"GET","path":"/multi/prod","toolset":"core"},"sql":"SELECT 3"}`)
	devDef := []byte(`{"api":{"id":"api_multi","name":"Dev Env V1","kind":"sql-read","method":"GET","path":"/multi/dev","toolset":"core"},"sql":"SELECT 1"}`)
	var prodObj, devObj contract.APIDefinition
	_ = json.Unmarshal(prodDef, &prodObj)
	_ = json.Unmarshal(devDef, &devObj)
	prodHash, _ := hash.DefinitionHash(prodObj)
	devHash, _ := hash.DefinitionHash(devObj)
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "api_multi", ReleaseNo: 3, Environment: "prod", DefinitionJSON: prodDef, DefinitionHash: prodHash, CreatedBy: "admin"})
	_ = st.CreateRelease(ctx, store.ReleaseRecord{APIID: "api_multi", ReleaseNo: 1, Environment: "dev", DefinitionJSON: devDef, DefinitionHash: devHash, CreatedBy: "admin"})
	_ = st.UpsertAPI(ctx, store.APIRecord{ID: "api_inactive", Name: "Inactive Draft"})
	_ = st.UpsertConsumer(ctx, store.ConsumerRecord{ID: "cons_w3", Name: "Wave3 Bot", Kind: "agent", Status: "active"})

	gov := governance.NewService(st, &policy.Policy{Version: "1", ADR: "0031", Hash: "p1"}, governance.Options{})
	h := httpcontrol.NewHandler(st, gov, nil, nil, nil)
	r := chi.NewRouter()
	h.Mount(r)
	r.Get("/readyz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ready","version":"test","role":"all"}`))
	})
	srv := httptest.NewServer(r)
	defer srv.Close()

	cfgPath := filepath.Join(t.TempDir(), "config.json")
	t.Setenv("BASTION_CONFIG", cfgPath)

	// Load project bastionsql.yaml defaults from temp cwd.
	projDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(projDir, "bastionsql.yaml"), []byte("version: bastionsql/v1\nproject: wave3-test\nserver: "+srv.URL+"\ndefaultEnvironment: dev\n"), 0o600)
	prevWD, _ := os.Getwd()
	_ = os.Chdir(projDir)
	t.Cleanup(func() { _ = os.Chdir(prevWD) })

	// Test login with --server from bastionsql.yaml and persistent --token before subcommand.
	if out, err := runCLI(t, "--token", adminTok, "login"); err != nil || !strings.Contains(out, "Signed in as admin") {
		t.Fatalf("login with persistent --token + bastionsql.yaml failed: err=%v out=%s", err, out)
	}

	// Test catalog ls -o json filtering (--env dev excludes inactive API & prod-only release if different).
	if out, err := runCLI(t, "catalog", "ls", "-o", "json"); err != nil || strings.Contains(out, "api_inactive") || !strings.Contains(out, "api_multi") {
		t.Fatalf("catalog ls -o json failed to filter inactive APIs: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "version", "-o", "yaml"); err != nil || !strings.Contains(out, "goVersion:") {
		t.Fatalf("version -o yaml failed: err=%v out=%s", err, out)
	}

	// Test api propose --env dev (using author1 so admin satisfies separation of duties on review reject) chooses devDef ("/multi/dev"), NOT prodDef ("/multi/prod").
	if out, err := runCLI(t, "--token", authorTok, "api", "propose", "api_multi", "--env", "dev", "-o", "json"); err != nil || !strings.Contains(out, "/multi/dev") || strings.Contains(out, "/multi/prod") {
		t.Fatalf("api propose --env dev picked wrong environment release: err=%v out=%s", err, out)
	}

	// Test review reject & user token ls & consumer binding ls|create & snapshot export|import & doctor & store backup.
	cands, _ := st.ListCandidates(ctx, "api_multi")
	if len(cands) == 0 {
		t.Fatalf("expected proposed candidate for api_multi")
	}
	if out, err := runCLI(t, "review", "reject", cands[0].ID, "--comment", "needs review"); err != nil || !strings.Contains(out, "state=REJECTED") {
		t.Fatalf("review reject failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "user", "token", "ls", "admin"); err != nil || !strings.Contains(out, "atok_w3_admin") {
		t.Fatalf("user token ls failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "binding", "create", "--consumer", "cons_w3", "--api", "api_multi", "--env", "dev", "--rate", "90"); err != nil || !strings.Contains(out, "cons_w3") {
		t.Fatalf("consumer binding create failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "consumer", "binding", "ls", "--consumer", "cons_w3"); err != nil || !strings.Contains(out, "api_multi") {
		t.Fatalf("consumer binding ls failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "datasource", "ls", "-o", "json"); err != nil || !strings.Contains(out, "items") {
		t.Fatalf("datasource ls failed: err=%v out=%s", err, out)
	}
	snapPath := filepath.Join(t.TempDir(), "snap.json")
	if out, err := runCLI(t, "snapshot", "export", "--out", snapPath); err != nil {
		t.Fatalf("snapshot export failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "snapshot", "import", "--file", snapPath); err != nil {
		t.Fatalf("snapshot import failed: err=%v out=%s", err, out)
	}
	if out, err := runCLI(t, "doctor", "-o", "json"); err != nil || !strings.Contains(out, `"healthy": true`) {
		t.Fatalf("doctor failed: err=%v out=%s", err, out)
	}
	backupOut := filepath.Join(t.TempDir(), "meta-backup.db")
	if out, err := runCLI(t, "store", "backup", "--from", dbPath, "--to", backupOut); err != nil {
		t.Fatalf("store backup VACUUM INTO failed: err=%v out=%s", err, out)
	}
	if fi, statErr := os.Stat(backupOut); statErr != nil || fi.Size() == 0 {
		t.Fatalf("expected non-empty SQLite backup file, got err=%v", statErr)
	}

	checkpointPath := filepath.Join(t.TempDir(), "audit-checkpoint.json")
	if _, err := runCLI(t, "audit", "checkpoint", "--store-dsn", dbPath,
		"--hmac-key", "cli-wave3-hmac-secret-0123456789", "--out", checkpointPath); err != nil {
		t.Fatalf("audit checkpoint failed: %v", err)
	}
	if fi, statErr := os.Stat(checkpointPath); statErr != nil || fi.Size() == 0 {
		t.Fatalf("expected a written audit checkpoint, got err=%v", statErr)
	}
	if _, err := runCLI(t, "audit", "verify", "--store-dsn", dbPath,
		"--hmac-key", "cli-wave3-hmac-secret-0123456789", "--checkpoint", checkpointPath); err != nil {
		t.Fatalf("audit verify --checkpoint failed: %v", err)
	}
}

func TestProjectComponentContract(t *testing.T) {
	path := filepath.Join(t.TempDir(), "component.yaml")
	for _, tc := range []struct {
		id, kind string
		valid    bool
	}{
		{"a.b-c_d", "mask_profile", true}, {"a", "row_scope", false}, {"UPPER", "row_scope", false},
		{"ab", "other", false}, {"ab", " row_scope ", false},
	} {
		raw := "id: " + tc.id + "\nkind: '" + tc.kind + "'\nname: '  Component  '\ncreatedBy: ignored\n"
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		c, err := readComponent(path)
		if tc.valid != (err == nil) {
			t.Fatalf("%+v: %v", tc, err)
		}
		if tc.valid {
			body, err := json.Marshal(c)
			if err != nil || c.Name != "Component" || string(c.Spec) != "{}" || bytes.Contains(body, []byte("createdBy")) {
				t.Fatalf("author fields: %s %v", body, err)
			}
		}
	}
}
