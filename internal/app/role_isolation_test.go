package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	configassets "github.com/andylaijianbo/bastionsql/v2/config"
	adrassets "github.com/andylaijianbo/bastionsql/v2/docs/adr"
	bconfig "github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	"github.com/andylaijianbo/bastionsql/v2/web"
)

func TestRoleDataRequiresMigratedSchemaAndSkipsControlWriters(t *testing.T) {
	ctx := context.Background()
	assets := Assets{
		WebFS:        web.Assets,
		MigrationsFS: migrations.FS,
		ConfigFS:     configassets.FS,
		AdrFS:        adrassets.FS,
	}
	baseCfg := bconfig.Config{
		Mode: "test", Role: bconfig.RoleData, StoreDialect: "sqlite",
		MasterKeyID: "k1", MasterKey: "test-master-key-0123456789abcdef",
		AuditHMACKey: "test-hmac-key-0123456789abcdef", ParamHashKey: "test-param-key-0123456789abcdef",
	}

	// 1. Unmigrated metadata DB refuses to start under role=data (no implicit DDL).
	badCfg := baseCfg
	badCfg.StoreDSN = filepath.Join(t.TempDir(), "unmigrated.db")
	badCfg.BootstrapAdminPassword = "super-secret-bootstrap-password-1"
	if _, err := Build(ctx, badCfg, assets); err == nil || !strings.Contains(err.Error(), "pre-migrated metadata schema") {
		t.Fatalf("expected unmigrated role=data startup to fail, got %v", err)
	}

	// 2. Pre-migrated DB with zero accounts: role=data starts, serves /readyz,
	// does NOT create the bootstrap admin and does NOT start webhook workers.
	dsn := filepath.Join(t.TempDir(), "shared.db")
	kr, err := crypto.NewKeyRing(baseCfg.MasterKeyID, []byte(baseCfg.MasterKey))
	if err != nil {
		t.Fatal(err)
	}
	st, err := sqlite.NewStore(ctx, dsn, migrations.FS, kr, []byte(baseCfg.AuditHMACKey))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	goodCfg := baseCfg
	goodCfg.StoreDSN = dsn
	goodCfg.BootstrapAdminPassword = "super-secret-bootstrap-password-1"
	goodCfg.SMTPAddr = "127.0.0.1:1025"
	goodCfg.SMTPFrom = "alerts@example.com"
	goodCfg.NotifyEmails = []string{"ops@example.com"}

	rt, err := Build(ctx, goodCfg, assets)
	if err != nil {
		t.Fatalf("Build(role=data) on pre-migrated schema: %v", err)
	}
	defer rt.Close()

	accts, err := rt.Store.ListAccounts(ctx)
	if err != nil || len(accts) != 0 {
		t.Fatalf("role=data must not bootstrap admin accounts: accounts=%v err=%v", accts, err)
	}
	if rt.webhooks != nil {
		t.Fatal("role=data must not start a webhook dispatcher")
	}
	if rt.emailNotify != nil {
		t.Fatal("role=data must not start an email notifier")
	}

	rec := httptest.NewRecorder()
	rt.Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("role=data /readyz expected 200 with migrated schema status, got %d: %s", rec.Code, rec.Body.String())
	}

}
