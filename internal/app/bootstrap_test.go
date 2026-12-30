package app

import (
	"context"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

func newBootstrapTestStore(t *testing.T, name string) *sqlite.Store {
	t.Helper()
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, "file:"+name+"?mode=memory&cache=shared", migrations.FS, kr, []byte("bootstrap-hmac-secret-0123456789"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestBootstrapFirstAdminCreatesOneTimePlatformAdmin(t *testing.T) {
	ctx := context.Background()
	st := newBootstrapTestStore(t, "bootstrap_admin")
	cfg := config.Config{
		BootstrapAdminUsername: "root",
		BootstrapAdminName:     "Root Operator",
		BootstrapAdminPassword: "correct-horse-battery",
	}
	if err := bootstrapFirstAdmin(ctx, st, cfg); err != nil {
		t.Fatalf("bootstrapFirstAdmin: %v", err)
	}
	acc, err := st.GetAccount(ctx, "root")
	if err != nil || acc == nil {
		t.Fatalf("GetAccount = (%+v, %v)", acc, err)
	}
	if acc.Name != "Root Operator" || acc.Kind != "human" || acc.Status != "active" {
		t.Fatalf("unexpected bootstrap account: %+v", acc)
	}
	if len(acc.Roles) != 1 || acc.Roles[0] != rbac.RolePlatformAdmin {
		t.Fatalf("expected platform-admin role, got %+v", acc.Roles)
	}
	if !authn.VerifyPassword(acc.PasswordHash, "correct-horse-battery") {
		t.Fatalf("bootstrap password does not verify")
	}

	// A later start must not reset or duplicate the account.
	cfg.BootstrapAdminUsername, cfg.BootstrapAdminPassword = "other", "another-password-value"
	if err := bootstrapFirstAdmin(ctx, st, cfg); err != nil {
		t.Fatalf("second bootstrapFirstAdmin: %v", err)
	}
	accounts, err := st.ListAccounts(ctx)
	if err != nil || len(accounts) != 1 {
		t.Fatalf("expected exactly one account after restart, got (%d, %v)", len(accounts), err)
	}
	reloaded, err := st.GetAccount(ctx, "root")
	if err != nil || reloaded == nil || !authn.VerifyPassword(reloaded.PasswordHash, "correct-horse-battery") {
		t.Fatalf("existing account was modified: (%+v, %v)", reloaded, err)
	}
}

func TestBootstrapFirstAdminValidationAndOptOut(t *testing.T) {
	ctx := context.Background()
	st := newBootstrapTestStore(t, "bootstrap_validation")
	if err := bootstrapFirstAdmin(ctx, st, config.Config{}); err != nil {
		t.Fatalf("empty password should be a no-op, got %v", err)
	}
	if accounts, _ := st.ListAccounts(ctx); len(accounts) != 0 {
		t.Fatalf("expected no accounts, got %d", len(accounts))
	}
	if err := bootstrapFirstAdmin(ctx, st, config.Config{BootstrapAdminPassword: "short"}); err == nil {
		t.Fatalf("expected short password to be rejected")
	}
	if err := bootstrapFirstAdmin(ctx, st, config.Config{BootstrapAdminUsername: "Bad Name", BootstrapAdminPassword: "long-enough-password"}); err == nil {
		t.Fatalf("expected invalid username to be rejected")
	}
}
