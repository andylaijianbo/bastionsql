package kms

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

type vaultConfig struct {
	Addr, Token, Namespace, TransitKey, CACert string
	Client                                     *http.Client
}

var vaultVersionRe = regexp.MustCompile(`^vault:v(\d+):`)

// decryptVault unwraps a Transit ciphertext. Only the plaintext data key is
// returned; the response body never reaches logs.
func decryptVault(ctx context.Context, cfg vaultConfig, ciphertext string) ([]byte, string, error) {
	addr := strings.TrimRight(strings.TrimSpace(cfg.Addr), "/")
	key := strings.TrimSpace(cfg.TransitKey)
	ciphertext = strings.TrimSpace(ciphertext)
	switch {
	case addr == "":
		return nil, "", fmt.Errorf("BASTION_VAULT_ADDR is required")
	case strings.TrimSpace(cfg.Token) == "":
		return nil, "", fmt.Errorf("BASTION_VAULT_TOKEN is required")
	case key == "":
		return nil, "", fmt.Errorf("BASTION_VAULT_TRANSIT_KEY is required")
	case ciphertext == "":
		return nil, "", fmt.Errorf("BASTION_VAULT_CIPHERTEXT is required")
	}
	version := "0"
	if m := vaultVersionRe.FindStringSubmatch(ciphertext); len(m) == 2 {
		version = m[1]
	}
	base := addr
	if !strings.HasSuffix(base, "/v1") {
		base += "/v1"
	}
	endpoint := base + "/transit/decrypt/" + url.PathEscape(key)
	body, err := json.Marshal(map[string]string{"ciphertext": ciphertext})
	if err != nil {
		return nil, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Vault-Token", strings.TrimSpace(cfg.Token))
	if ns := strings.TrimSpace(cfg.Namespace); ns != "" {
		req.Header.Set("X-Vault-Namespace", ns)
	}
	client, err := vaultHTTPClient(cfg)
	if err != nil {
		return nil, "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", fmt.Errorf("decrypt request failed: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, "", fmt.Errorf("read decrypt response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("decrypt failed with HTTP %d%s", resp.StatusCode, vaultErrorDetail(raw))
	}
	var out struct {
		Data struct {
			Plaintext string `json:"plaintext"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, "", fmt.Errorf("decode decrypt response: %w", err)
	}
	plain, err := base64.StdEncoding.DecodeString(out.Data.Plaintext)
	if err != nil || len(plain) == 0 {
		return nil, "", fmt.Errorf("decrypt response did not contain a valid plaintext key")
	}
	return plain, version, nil
}

// vaultErrorDetail extracts Vault's error strings without echoing the token or
// ciphertext.
func vaultErrorDetail(raw []byte) string {
	var out struct {
		Errors []string `json:"errors"`
	}
	if json.Unmarshal(raw, &out) == nil && len(out.Errors) > 0 {
		msg := strings.Join(out.Errors, "; ")
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return ": " + msg
	}
	return ""
}

func vaultHTTPClient(cfg vaultConfig) (*http.Client, error) {
	client := cfg.Client
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	caPath := strings.TrimSpace(cfg.CACert)
	if caPath == "" {
		return client, nil
	}
	pem, err := os.ReadFile(caPath)
	if err != nil {
		return nil, fmt.Errorf("read BASTION_VAULT_CACERT: %w", err)
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("BASTION_VAULT_CACERT contains no certificates")
	}
	clone := *client
	clone.Transport = &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}
	return &clone, nil
}
