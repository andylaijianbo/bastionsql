// Package kms resolves the data-encryption key from an external key provider.
// The control plane keeps only the resolved key in memory; the provider
// ciphertext and credentials come from configuration, never from the store.
package kms

import (
	"context"
	"fmt"
	"net/http"
	"strings"
)

// Options is the provider configuration derived from the environment.
type Options struct {
	Provider      string
	KeyID         string
	PreviousKeyID string

	VaultAddr           string
	VaultToken          string
	VaultNamespace      string
	VaultTransitKey     string
	VaultCiphertext     string
	PreviousVaultCipher string
	VaultCACert         string

	AWSRegion             string
	AWSEndpoint           string
	AWSKeyID              string
	AWSCiphertext         string
	PreviousAWSCiphertext string
	AWSAccessKeyID        string
	AWSSecretAccessKey    string
	AWSSessionToken       string

	HTTPClient *http.Client
}

// Material is the resolved active (and optional previous) data key.
type Material struct {
	Provider   string
	ActiveID   string
	Active     []byte
	PreviousID string
	Previous   []byte
}

// Resolve returns the configured key material. The env provider is handled by
// the local key ring and therefore yields an empty Material.
func Resolve(ctx context.Context, opt Options) (Material, error) {
	switch strings.ToLower(strings.TrimSpace(opt.Provider)) {
	case "", "env", "environment":
		return Material{Provider: "env"}, nil
	case "vault", "vault-transit":
		return resolveVault(ctx, opt)
	case "aws", "aws-kms":
		return resolveAWS(ctx, opt)
	default:
		return Material{}, fmt.Errorf("unsupported key provider %q (use env, vault or aws-kms)", opt.Provider)
	}
}

func resolveVault(ctx context.Context, opt Options) (Material, error) {
	cfg := vaultConfig{
		Addr: opt.VaultAddr, Token: opt.VaultToken, Namespace: opt.VaultNamespace,
		TransitKey: opt.VaultTransitKey, CACert: opt.VaultCACert, Client: opt.HTTPClient,
	}
	active, version, err := decryptVault(ctx, cfg, opt.VaultCiphertext)
	if err != nil {
		return Material{}, fmt.Errorf("vault: %w", err)
	}
	if err := validateKey(active, "vault"); err != nil {
		return Material{}, err
	}
	idBase := strings.TrimSpace(opt.KeyID)
	if idBase == "" {
		idBase = cfg.TransitKey
	}
	mat := Material{
		Provider: "vault", ActiveID: safeKeyID(idBase) + "-v" + version, Active: active,
	}
	if strings.TrimSpace(opt.PreviousVaultCipher) != "" {
		prev, prevVersion, err := decryptVault(ctx, cfg, opt.PreviousVaultCipher)
		if err != nil {
			return Material{}, fmt.Errorf("vault previous key: %w", err)
		}
		if err := validateKey(prev, "vault previous"); err != nil {
			return Material{}, err
		}
		prevID := strings.TrimSpace(opt.PreviousKeyID)
		if prevID == "" {
			prevID = idBase
		}
		mat.PreviousID = safeKeyID(prevID) + "-v" + prevVersion
		mat.Previous = prev
	}
	if mat.PreviousID != "" && mat.PreviousID == mat.ActiveID {
		return Material{}, fmt.Errorf("vault previous and active ciphertext resolve to the same key version")
	}
	return mat, nil
}

func resolveAWS(ctx context.Context, opt Options) (Material, error) {
	cfg := awsConfig{
		Region: opt.AWSRegion, Endpoint: opt.AWSEndpoint, KeyID: opt.AWSKeyID,
		AccessKeyID: opt.AWSAccessKeyID, SecretAccessKey: opt.AWSSecretAccessKey, SessionToken: opt.AWSSessionToken,
		Client: opt.HTTPClient,
	}
	active, err := decryptAWS(ctx, cfg, opt.AWSCiphertext)
	if err != nil {
		return Material{}, fmt.Errorf("aws kms: %w", err)
	}
	if err := validateKey(active, "aws kms"); err != nil {
		return Material{}, err
	}
	activeID := strings.TrimSpace(opt.KeyID)
	if activeID == "" {
		return Material{}, fmt.Errorf("aws kms: BASTION_MASTER_KEY_ID is required so envelopes can identify the key version")
	}
	mat := Material{Provider: "aws-kms", ActiveID: safeKeyID(activeID), Active: active}
	if strings.TrimSpace(opt.PreviousAWSCiphertext) != "" {
		prev, err := decryptAWS(ctx, cfg, opt.PreviousAWSCiphertext)
		if err != nil {
			return Material{}, fmt.Errorf("aws kms previous key: %w", err)
		}
		if err := validateKey(prev, "aws kms previous"); err != nil {
			return Material{}, err
		}
		prevID := strings.TrimSpace(opt.PreviousKeyID)
		if prevID == "" {
			return Material{}, fmt.Errorf("aws kms: BASTION_PREVIOUS_KEY_ID is required with a previous ciphertext")
		}
		mat.PreviousID, mat.Previous = safeKeyID(prevID), prev
	}
	return mat, nil
}

func safeKeyID(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		raw = "kms"
	}
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	return b.String()
}

func validateKey(key []byte, label string) error {
	if len(key) < 32 {
		return fmt.Errorf("%s data key must decode to at least 32 bytes", label)
	}
	return nil
}
