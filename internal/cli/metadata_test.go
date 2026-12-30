package cli

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/app"
	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
)

func TestOperationalStoreSelectionAndKeyRotation(t *testing.T) {
	cfg := config.Config{StoreDSN: ":memory:", StoreDialect: "sqlite", MasterKey: "active-key", MasterKeyID: "active", PreviousKeyID: "old", PreviousMasterKey: "old-key"}
	assets := app.Assets{MigrationsFS: migrations.FS}
	st, kr, err := openStoreFromConfig(t.Context(), cfg, assets)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	old, err := crypto.NewKeyRing("old", []byte(cfg.PreviousMasterKey))
	if err != nil {
		t.Fatal(err)
	}
	payload, err := old.Encrypt([]byte("test"))
	if err != nil {
		t.Fatal(err)
	}
	if data, id, err := kr.Decrypt(payload); err != nil || id != "old" || string(data) != "test" || kr.ActiveKeyID() != "active" {
		t.Fatalf("previous key unavailable: id=%s err=%v", id, err)
	}
	// Invalid schema fails before dialing, even on a machine without PostgreSQL.
	cfg.PGSchema = "bad schema"
	for _, tc := range []struct{ dialect, url string }{{"PoStGrEs", ""}, {"POSTGRESQL", ""}, {"sqlite", "postgres://example.invalid"}} {
		cfg.StoreDialect, cfg.PGURL = tc.dialect, tc.url
		if db, _, err := openStoreFromConfig(t.Context(), cfg, assets); err == nil {
			db.Close()
			t.Errorf("expected PostgreSQL for %v", tc)
		} else if !strings.Contains(err.Error(), "invalid postgres schema") {
			t.Errorf("unexpected error: %v", err)
		}
	}
}
