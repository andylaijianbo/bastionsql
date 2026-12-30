package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/config"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
)

func TestPrepareKeysResolvesVaultAndDerivesSubkeys(t *testing.T) {
	dataKey := make([]byte, 32)
	for i := range dataKey {
		dataKey[i] = byte(i + 1)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]string{
			"plaintext": base64.StdEncoding.EncodeToString(dataKey),
		}})
	}))
	defer srv.Close()
	cfg := config.Config{
		KeyProvider: "vault", VaultAddr: srv.URL, VaultToken: "token",
		VaultTransitKey: "orders", VaultCiphertext: "vault:v4:abc", MasterKeyID: "master",
	}
	if err := PrepareKeys(context.Background(), &cfg); err != nil {
		t.Fatalf("PrepareKeys: %v", err)
	}
	if cfg.MasterKeyID != "master-v4" || cfg.MasterKey == "" {
		t.Fatalf("external key was not installed: id=%q key=%q", cfg.MasterKeyID, cfg.MasterKey)
	}
	if cfg.AuditHMACKey == "" || cfg.ParamHashKey == "" {
		t.Fatal("derived subkeys were not populated")
	}
	kr, err := MetadataKeyRing(cfg)
	if err != nil {
		t.Fatalf("MetadataKeyRing: %v", err)
	}
	sealed, err := kr.Encrypt([]byte("datasource password"))
	if err != nil {
		t.Fatalf("Encrypt: %v", err)
	}
	plain, keyID, err := kr.Decrypt(sealed)
	if err != nil || string(plain) != "datasource password" || keyID != "master-v4" {
		t.Fatalf("round trip failed: %q %q %v", plain, keyID, err)
	}
	kr2, err := crypto.NewKeyRing("master-v4", dataKey)
	if err != nil || kr2.ActiveKeyID() != "master-v4" {
		t.Fatalf("keyring built from provider key: %v", err)
	}
}

func TestPrepareKeysFailsWhenProviderUnavailable(t *testing.T) {
	cfg := config.Config{KeyProvider: "vault", VaultAddr: "http://127.0.0.1:1", VaultToken: "token", VaultTransitKey: "orders", VaultCiphertext: "vault:v1:x"}
	if err := PrepareKeys(context.Background(), &cfg); err == nil {
		t.Fatal("expected an unavailable Vault to fail startup")
	}
}
