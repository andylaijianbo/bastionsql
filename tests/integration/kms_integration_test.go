//go:build integration

package integration_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto/kms"
)

func TestVaultTransitIntegration(t *testing.T) {
	addr := strings.TrimRight(strings.TrimSpace(os.Getenv("BASTION_IT_VAULT_ADDR")), "/")
	token := strings.TrimSpace(os.Getenv("BASTION_IT_VAULT_TOKEN"))
	if addr == "" || token == "" {
		t.Skip("BASTION_IT_VAULT_ADDR / BASTION_IT_VAULT_TOKEN not set; skipping Vault Transit integration test")
	}
	keyName := strings.TrimSpace(os.Getenv("BASTION_IT_VAULT_TRANSIT_KEY"))
	if keyName == "" {
		keyName = "bastion-master"
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 10 * time.Second}

	// Idempotently enable the transit secrets engine and create the test key.
	status, raw := vaultDo(t, ctx, client, addr, token, http.MethodPost, "/v1/sys/mounts/transit", map[string]any{"type": "transit"})
	if status != http.StatusOK && status != http.StatusNoContent && !(status == http.StatusBadRequest && strings.Contains(string(raw), "path is already in use")) {
		t.Fatalf("enable transit engine failed (HTTP %d): %s", status, string(raw))
	}
	status, raw = vaultDo(t, ctx, client, addr, token, http.MethodPost, "/v1/transit/keys/"+url.PathEscape(keyName), nil)
	if status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("create transit key %q failed (HTTP %d): %s", keyName, status, string(raw))
	}

	plain := make([]byte, 32)
	if _, err := rand.Read(plain); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	status, raw = vaultDo(t, ctx, client, addr, token, http.MethodPost, "/v1/transit/encrypt/"+url.PathEscape(keyName), map[string]string{
		"plaintext": base64.StdEncoding.EncodeToString(plain),
	})
	if status != http.StatusOK {
		t.Fatalf("encrypt via Vault Transit failed (HTTP %d): %s", status, string(raw))
	}
	var encResp struct {
		Data struct {
			Ciphertext string `json:"ciphertext"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &encResp); err != nil || !strings.HasPrefix(encResp.Data.Ciphertext, "vault:v") {
		t.Fatalf("unexpected Vault encrypt response: %s (err=%v)", string(raw), err)
	}

	mat, err := kms.Resolve(ctx, kms.Options{
		Provider:        "vault",
		KeyID:           "it-vault",
		VaultAddr:       addr,
		VaultToken:      token,
		VaultTransitKey: keyName,
		VaultCiphertext: encResp.Data.Ciphertext,
	})
	if err != nil {
		t.Fatalf("kms.Resolve(vault): %v", err)
	}
	if mat.Provider != "vault" {
		t.Fatalf("expected provider=vault, got %q", mat.Provider)
	}
	if !strings.HasPrefix(mat.ActiveID, "it-vault-v") {
		t.Fatalf("unexpected ActiveID %q", mat.ActiveID)
	}
	if !bytes.Equal(mat.Active, plain) {
		t.Fatalf("Vault decrypted key mismatch")
	}

	if _, err := kms.Resolve(ctx, kms.Options{
		Provider:        "vault",
		KeyID:           "it-vault",
		VaultAddr:       addr,
		VaultToken:      "invalid-token-for-negative-test",
		VaultTransitKey: keyName,
		VaultCiphertext: encResp.Data.Ciphertext,
	}); err == nil {
		t.Fatal("expected Vault Transit decrypt with invalid token to fail closed")
	}
}

func TestAWSKMSLocalStackIntegration(t *testing.T) {
	endpoint := strings.TrimSpace(os.Getenv("BASTION_IT_AWS_KMS_ENDPOINT"))
	region := strings.TrimSpace(os.Getenv("BASTION_IT_AWS_REGION"))
	if endpoint == "" || region == "" {
		t.Skip("BASTION_IT_AWS_KMS_ENDPOINT / BASTION_IT_AWS_REGION not set; skipping AWS KMS (LocalStack) integration test")
	}
	akid := strings.TrimSpace(os.Getenv("BASTION_IT_AWS_ACCESS_KEY_ID"))
	if akid == "" {
		akid = "test"
	}
	secret := strings.TrimSpace(os.Getenv("BASTION_IT_AWS_SECRET_ACCESS_KEY"))
	if secret == "" {
		secret = "test"
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 10 * time.Second}

	// Create a KMS key via SigV4-signed HTTP JSON 1.1 API.
	createRaw := awsKMSCall(t, ctx, client, endpoint, region, akid, secret, "TrentService.CreateKey", map[string]any{
		"Description": "bastionsql-integration-kms",
	})
	var createResp struct {
		KeyMetadata struct {
			KeyID string `json:"KeyId"`
		} `json:"KeyMetadata"`
	}
	if err := json.Unmarshal(createRaw, &createResp); err != nil || createResp.KeyMetadata.KeyID == "" {
		t.Fatalf("unexpected CreateKey response: %s (err=%v)", string(createRaw), err)
	}

	plain := make([]byte, 32)
	if _, err := rand.Read(plain); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	encRaw := awsKMSCall(t, ctx, client, endpoint, region, akid, secret, "TrentService.Encrypt", map[string]any{
		"KeyId":     createResp.KeyMetadata.KeyID,
		"Plaintext": base64.StdEncoding.EncodeToString(plain),
	})
	var encResp struct {
		CiphertextBlob string `json:"CiphertextBlob"`
	}
	if err := json.Unmarshal(encRaw, &encResp); err != nil || encResp.CiphertextBlob == "" {
		t.Fatalf("unexpected Encrypt response: %s (err=%v)", string(encRaw), err)
	}

	mat, err := kms.Resolve(ctx, kms.Options{
		Provider:           "aws-kms",
		KeyID:              "it-kms",
		AWSRegion:          region,
		AWSEndpoint:        endpoint,
		AWSAccessKeyID:     akid,
		AWSSecretAccessKey: secret,
		AWSCiphertext:      encResp.CiphertextBlob,
	})
	if err != nil {
		t.Fatalf("kms.Resolve(aws-kms): %v", err)
	}
	if mat.Provider != "aws-kms" {
		t.Fatalf("expected provider=aws-kms, got %q", mat.Provider)
	}
	if mat.ActiveID != "it-kms" {
		t.Fatalf("unexpected ActiveID %q", mat.ActiveID)
	}
	if !bytes.Equal(mat.Active, plain) {
		t.Fatalf("AWS KMS decrypted key mismatch")
	}
}

func vaultDo(t *testing.T, ctx context.Context, client *http.Client, addr, token, method, path string, body any) (int, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal Vault body: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, addr+path, rdr)
	if err != nil {
		t.Fatalf("new Vault request: %v", err)
	}
	req.Header.Set("X-Vault-Token", token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("Vault %s %s failed: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		t.Fatalf("read Vault response: %v", err)
	}
	return resp.StatusCode, raw
}

func awsKMSCall(t *testing.T, ctx context.Context, client *http.Client, endpoint, region, akid, secret, target string, payload map[string]any) []byte {
	t.Helper()
	b, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal KMS body: %v", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(b))
	if err != nil {
		t.Fatalf("new KMS request: %v", err)
	}
	req.Header.Set("Content-Type", "application/x-amz-json-1.1")
	req.Header.Set("X-Amz-Target", target)
	signSigV4(req, b, region, "kms", akid, secret, time.Now().UTC())

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("KMS %s request failed: %v", target, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		t.Fatalf("read KMS %s response: %v", target, err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("KMS %s failed (HTTP %d): %s", target, resp.StatusCode, string(raw))
	}
	return raw
}

func signSigV4(req *http.Request, payload []byte, region, service, akid, secret string, now time.Time) {
	amzDate := now.Format("20060102T150405Z")
	date := now.Format("20060102")
	req.Header.Set("X-Amz-Date", amzDate)
	headers := map[string]string{
		"content-type": strings.TrimSpace(req.Header.Get("Content-Type")),
		"host":         req.URL.Host,
		"x-amz-date":   amzDate,
		"x-amz-target": strings.TrimSpace(req.Header.Get("X-Amz-Target")),
	}
	names := make([]string, 0, len(headers))
	for k := range headers {
		names = append(names, k)
	}
	sort.Strings(names)
	var canonicalHeaders strings.Builder
	for _, k := range names {
		canonicalHeaders.WriteString(k)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(headers[k])
		canonicalHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(names, ";")
	uri := req.URL.EscapedPath()
	if uri == "" {
		uri = "/"
	}
	canonical := strings.Join([]string{
		req.Method, uri, req.URL.Query().Encode(), canonicalHeaders.String(), signedHeaders, sha256HexIT(payload),
	}, "\n")
	scope := date + "/" + region + "/" + service + "/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256HexIT([]byte(canonical))
	key := hmacSHA256IT([]byte("AWS4"+secret), date)
	key = hmacSHA256IT(key, region)
	key = hmacSHA256IT(key, service)
	key = hmacSHA256IT(key, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256IT(key, stringToSign))
	req.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s", akid, scope, signedHeaders, sig))
}

func sha256HexIT(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256IT(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(data))
	return mac.Sum(nil)
}
