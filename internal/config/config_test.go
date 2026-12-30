package config

import (
	"strings"
	"testing"
)

func clearKeyEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		"BASTION_MODE", "BASTION_MASTER_KEY", "BASTION_SECRET_KEY", "BASTION_MASTER_KEY_ID",
		"BASTION_AUDIT_HMAC_KEY", "BASTION_PARAM_HASH_KEY",
		"BASTION_ALLOW_PRIVATE_IP", "BASTION_ALLOW_EPHEMERAL_KEYS",
	} {
		t.Setenv(key, "")
	}
}

func TestEnsureEphemeralKeysRequiresMasterKeyByDefault(t *testing.T) {
	clearKeyEnv(t)
	cfg := LoadFromEnv()
	if err := cfg.EnsureEphemeralKeys(); err == nil {
		t.Fatal("expected EnsureEphemeralKeys to fail without BASTION_MASTER_KEY")
	} else if !strings.Contains(err.Error(), "BASTION_ALLOW_EPHEMERAL_KEYS") {
		t.Fatalf("error should name BASTION_ALLOW_EPHEMERAL_KEYS, got %q", err.Error())
	}
	if cfg.MasterKey != "" {
		t.Fatalf("failed EnsureEphemeralKeys must not generate a key, got %q", cfg.MasterKey)
	}
}

func TestEnsureEphemeralKeysRequiresMasterKeyInEveryMode(t *testing.T) {
	for _, mode := range []string{"", "server", "dev", "test", "demo"} {
		wantMode := mode
		if wantMode == "" {
			wantMode = "server"
		}
		t.Run(wantMode, func(t *testing.T) {
			clearKeyEnv(t)
			t.Setenv("BASTION_MODE", mode)
			cfg := LoadFromEnv()
			if cfg.Mode != wantMode {
				t.Fatalf("BASTION_MODE=%q loaded as %q, want %q", mode, cfg.Mode, wantMode)
			}
			if cfg.AllowEphemeralKeys {
				t.Fatal("AllowEphemeralKeys must be false unless explicitly opted in")
			}
			if err := cfg.EnsureEphemeralKeys(); err == nil {
				t.Fatalf("mode %q without a master key must fail closed", cfg.Mode)
			} else if !strings.Contains(err.Error(), "BASTION_ALLOW_EPHEMERAL_KEYS") {
				t.Fatalf("error should name BASTION_ALLOW_EPHEMERAL_KEYS, got %q", err.Error())
			}
			if cfg.MasterKey != "" {
				t.Fatalf("failed EnsureEphemeralKeys must not generate a key, got %q", cfg.MasterKey)
			}
		})
	}
}

func TestEnsureEphemeralKeysPrivateIPDoesNotWaiveMasterKey(t *testing.T) {
	clearKeyEnv(t)
	t.Setenv("BASTION_MODE", "server")
	t.Setenv("BASTION_ALLOW_PRIVATE_IP", "true")
	cfg := LoadFromEnv()
	if !cfg.AllowPrivateIP {
		t.Fatal("expected AllowPrivateIP to be loaded from env")
	}
	if cfg.AllowEphemeralKeys {
		t.Fatal("AllowEphemeralKeys must be false unless explicitly opted in")
	}
	if err := cfg.EnsureEphemeralKeys(); err == nil {
		t.Fatal("expected BASTION_ALLOW_PRIVATE_IP alone not to waive the master key")
	}
	if cfg.MasterKey != "" {
		t.Fatalf("expected no generated master key on failure, got %q", cfg.MasterKey)
	}
}

func TestEnsureEphemeralKeysExplicitOptInAllowsRandomKey(t *testing.T) {
	clearKeyEnv(t)
	t.Setenv("BASTION_MODE", "server")
	t.Setenv("BASTION_ALLOW_PRIVATE_IP", "true")
	t.Setenv("BASTION_ALLOW_EPHEMERAL_KEYS", "true")
	cfg := LoadFromEnv()
	if !cfg.AllowEphemeralKeys {
		t.Fatal("expected AllowEphemeralKeys to be loaded from env")
	}
	if err := cfg.EnsureEphemeralKeys(); err != nil {
		t.Fatalf("expected BASTION_ALLOW_EPHEMERAL_KEYS=true to allow startup without a master key: %v", err)
	}
	if len(cfg.MasterKey) != 64 {
		t.Fatalf("expected 32-byte hex ephemeral key (64 chars), got %d chars", len(cfg.MasterKey))
	}
	if cfg.AuditHMACKey != deriveSubkeyHex(cfg.MasterKey, "audit-hmac-v1") {
		t.Fatal("expected AuditHMACKey to be derived from the ephemeral master key")
	}
	if cfg.ParamHashKey != deriveSubkeyHex(cfg.MasterKey, "param-hash-v1") {
		t.Fatal("expected ParamHashKey to be derived from the ephemeral master key")
	}
}

func TestEnsureEphemeralKeysDemoExplicitFieldOptIn(t *testing.T) {
	clearKeyEnv(t)
	// Mirrors internal/cli.runDemo: demo mode opts in directly, without env vars.
	cfg := Config{Mode: "demo", AllowPrivateIP: true, AllowEphemeralKeys: true}
	if err := cfg.EnsureEphemeralKeys(); err != nil {
		t.Fatalf("expected demo config to generate an ephemeral key: %v", err)
	}
	if len(cfg.MasterKey) != 64 {
		t.Fatalf("expected 32-byte hex ephemeral key (64 chars), got %d chars", len(cfg.MasterKey))
	}
}

func TestEnsureEphemeralKeysConfiguredKeysArePreserved(t *testing.T) {
	const masterKey = "test-master-key-0123456789abcdef"

	t.Run("explicit master key", func(t *testing.T) {
		clearKeyEnv(t)
		t.Setenv("BASTION_MODE", "server")
		t.Setenv("BASTION_MASTER_KEY", masterKey)
		t.Setenv("BASTION_ALLOW_PRIVATE_IP", "true")
		cfg := LoadFromEnv()
		if err := cfg.EnsureEphemeralKeys(); err != nil {
			t.Fatalf("expected configured master key to satisfy startup: %v", err)
		}
		if cfg.MasterKey != masterKey {
			t.Fatalf("expected configured master key to be preserved, got %q", cfg.MasterKey)
		}
		if cfg.AuditHMACKey != deriveSubkeyHex(masterKey, "audit-hmac-v1") {
			t.Fatal("expected AuditHMACKey to be derived from configured master key")
		}
		if cfg.ParamHashKey != deriveSubkeyHex(masterKey, "param-hash-v1") {
			t.Fatal("expected ParamHashKey to be derived from configured master key")
		}
		wantOAuth := deriveSubkeyHex(masterKey, "oauth-signing-v2")
		if cfg.OAuthSigningKey != wantOAuth {
			t.Fatalf("expected OAuthSigningKey to be derived from configured master key, got %q", cfg.OAuthSigningKey)
		}
		if cfg.OAuthSigningKey == cfg.ParamHashKey || cfg.OAuthSigningKey == cfg.AuditHMACKey {
			t.Fatal("OAuthSigningKey must be domain-separated from ParamHashKey and AuditHMACKey")
		}
		if cfg.PreviousOAuthSigningKey != "" {
			t.Fatalf("expected no PreviousOAuthSigningKey without BASTION_PREVIOUS_MASTER_KEY, got %q", cfg.PreviousOAuthSigningKey)
		}
	})

	t.Run("previous master key rotates OAuth signing key", func(t *testing.T) {
		clearKeyEnv(t)
		t.Setenv("BASTION_MODE", "server")
		t.Setenv("BASTION_MASTER_KEY", masterKey)
		t.Setenv("BASTION_PREVIOUS_MASTER_KEY", "previous-master-key-0123456789abcdef")
		cfg := LoadFromEnv()
		if err := cfg.EnsureEphemeralKeys(); err != nil {
			t.Fatalf("EnsureEphemeralKeys: %v", err)
		}
		if want := deriveSubkeyHex("previous-master-key-0123456789abcdef", "oauth-signing-v2"); cfg.PreviousOAuthSigningKey != want {
			t.Fatalf("PreviousOAuthSigningKey = %q, want %q", cfg.PreviousOAuthSigningKey, want)
		}
	})

	t.Run("legacy BASTION_SECRET_KEY", func(t *testing.T) {
		clearKeyEnv(t)
		t.Setenv("BASTION_MODE", "server")
		t.Setenv("BASTION_SECRET_KEY", masterKey)
		cfg := LoadFromEnv()
		if err := cfg.EnsureEphemeralKeys(); err != nil {
			t.Fatalf("expected legacy BASTION_SECRET_KEY to satisfy startup: %v", err)
		}
		if cfg.MasterKey != masterKey {
			t.Fatalf("expected legacy secret to populate master key, got %q", cfg.MasterKey)
		}
	})

	t.Run("explicit subkeys", func(t *testing.T) {
		clearKeyEnv(t)
		t.Setenv("BASTION_MODE", "server")
		t.Setenv("BASTION_MASTER_KEY", masterKey)
		t.Setenv("BASTION_AUDIT_HMAC_KEY", "explicit-audit-hmac-key")
		t.Setenv("BASTION_PARAM_HASH_KEY", "explicit-param-hash-key")
		cfg := LoadFromEnv()
		if err := cfg.EnsureEphemeralKeys(); err != nil {
			t.Fatalf("EnsureEphemeralKeys: %v", err)
		}
		if cfg.AuditHMACKey != "explicit-audit-hmac-key" {
			t.Fatalf("expected explicit AuditHMACKey to be preserved, got %q", cfg.AuditHMACKey)
		}
		if cfg.ParamHashKey != "explicit-param-hash-key" {
			t.Fatalf("expected explicit ParamHashKey to be preserved, got %q", cfg.ParamHashKey)
		}
	})
}
