package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/authn"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/audit"
)

const minBootstrapPasswordLen = 12

var bootstrapAccountIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

// bootstrapFirstAdmin creates the first platform administrator when the
// account table is empty and BASTION_BOOTSTRAP_ADMIN_PASSWORD is set. It is a
// one-time, opt-in path for clean deployments; once any account exists the
// environment variable is ignored so a restart can never reset credentials.
func bootstrapFirstAdmin(ctx context.Context, st store.Store, cfg config.Config) error {
	password := strings.TrimSpace(cfg.BootstrapAdminPassword)
	if password == "" {
		return nil
	}
	accounts, err := st.ListAccounts(ctx)
	if err != nil {
		return fmt.Errorf("list accounts for bootstrap: %w", err)
	}
	if len(accounts) > 0 {
		slog.Warn("bootstrap admin ignored: store already has accounts", "accounts", len(accounts))
		return nil
	}
	username := strings.ToLower(strings.TrimSpace(cfg.BootstrapAdminUsername))
	if username == "" {
		username = "admin"
	}
	if !bootstrapAccountIDPattern.MatchString(username) {
		return errors.New("BASTION_BOOTSTRAP_ADMIN_USERNAME must be a lowercase slug (letters, digits, . _ -)")
	}
	if len(password) < minBootstrapPasswordLen {
		return fmt.Errorf("BASTION_BOOTSTRAP_ADMIN_PASSWORD must be at least %d characters", minBootstrapPasswordLen)
	}
	name := strings.TrimSpace(cfg.BootstrapAdminName)
	if name == "" {
		name = "Platform Administrator"
	}
	passwordHash, err := authn.HashPassword(password)
	if err != nil {
		return fmt.Errorf("hash bootstrap admin password: %w", err)
	}
	account := store.AccountRecord{
		ID:           username,
		Name:         name,
		Kind:         store.KindHuman,
		Roles:        []string{rbac.RolePlatformAdmin},
		Status:       store.StatusActive,
		PasswordHash: passwordHash,
	}
	if err := st.UpsertAccount(ctx, account); err != nil {
		return fmt.Errorf("create bootstrap admin: %w", err)
	}
	audit.Record(ctx, st, audit.Event{
		ActorID: "system", Action: "account.bootstrapped", ResourceType: "account", ResourceID: username,
		Summary: "Created the first platform administrator from bootstrap configuration",
	})
	slog.Info("bootstrap admin created; remove BASTION_BOOTSTRAP_ADMIN_PASSWORD after first start", "account_id", username)
	return nil
}
