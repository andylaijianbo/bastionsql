package kms

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestResolveVault(t *testing.T) {
	active := strings.Repeat("a", 32)
	previous := strings.Repeat("b", 32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/transit/decrypt/orders" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		if r.Header.Get("X-Vault-Token") != "vault-token" || r.Header.Get("X-Vault-Namespace") != "team-a" {
			t.Errorf("missing Vault headers: %#v", r.Header)
		}
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		key := active
		if strings.Contains(body["ciphertext"], "old") {
			key = previous
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]string{
			"plaintext": base64.StdEncoding.EncodeToString([]byte(key)),
		}})
	}))
	defer srv.Close()

	mat, err := Resolve(context.Background(), Options{
		Provider: "vault", KeyID: "master", PreviousKeyID: "master-old",
		VaultAddr: srv.URL, VaultToken: "vault-token", VaultNamespace: "team-a",
		VaultTransitKey: "orders", VaultCiphertext: "vault:v3:new", PreviousVaultCipher: "vault:v2:old",
	})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if mat.ActiveID != "master-v3" || string(mat.Active) != active {
		t.Fatalf("unexpected active key: %+v", mat)
	}
	if mat.PreviousID != "master-old-v2" || string(mat.Previous) != previous {
		t.Fatalf("unexpected previous key: %+v", mat)
	}
}

func TestResolveVaultFailsClosed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"errors":["permission denied"]}`))
	}))
	defer srv.Close()
	_, err := Resolve(context.Background(), Options{
		Provider: "vault", VaultAddr: srv.URL, VaultToken: "token", VaultTransitKey: "orders", VaultCiphertext: "vault:v1:x",
	})
	if err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Fatalf("expected Vault error, got %v", err)
	}
}

func TestResolveAWSKMSSignsRequest(t *testing.T) {
	plain := strings.Repeat("c", 32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Amz-Target") != "TrentService.Decrypt" {
			t.Errorf("missing KMS target: %#v", r.Header)
		}
		if auth := r.Header.Get("Authorization"); !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=AKID/") || !strings.Contains(auth, "/us-east-1/kms/aws4_request") {
			t.Errorf("request was not SigV4 signed: %q", r.Header.Get("Authorization"))
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"Plaintext": base64.StdEncoding.EncodeToString([]byte(plain))})
	}))
	defer srv.Close()

	mat, err := Resolve(context.Background(), Options{
		Provider: "aws-kms", KeyID: "kms-k1", AWSRegion: "us-east-1", AWSEndpoint: srv.URL,
		AWSAccessKeyID: "AKID", AWSSecretAccessKey: "secret", AWSCiphertext: base64.StdEncoding.EncodeToString([]byte("ciphertext")),
	})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if mat.ActiveID != "kms-k1" || string(mat.Active) != plain {
		t.Fatalf("unexpected material: %+v", mat)
	}
}

func TestResolveAWSRequiresKeyIDAndCredentials(t *testing.T) {
	_, err := Resolve(context.Background(), Options{Provider: "aws-kms", AWSRegion: "us-east-1"})
	if err == nil || !strings.Contains(err.Error(), "BASTION_AWS_KMS_CIPHERTEXT") {
		t.Fatalf("expected missing ciphertext error, got %v", err)
	}
	t.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	_, err = Resolve(context.Background(), Options{
		Provider: "aws-kms", AWSRegion: "us-east-1", AWSAccessKeyID: "AKID",
		AWSCiphertext: base64.StdEncoding.EncodeToString([]byte("ciphertext")),
	})
	if err == nil || !strings.Contains(err.Error(), "BASTION_AWS_SECRET_ACCESS_KEY") {
		t.Fatalf("expected incomplete credentials error, got %v", err)
	}
}

func TestResolveEnvProviderIsLocal(t *testing.T) {
	mat, err := Resolve(context.Background(), Options{Provider: ""})
	if err != nil || mat.Provider != "env" || len(mat.Active) != 0 {
		t.Fatalf("unexpected env material: %+v (%v)", mat, err)
	}
	if _, err := Resolve(context.Background(), Options{Provider: "unknown"}); err == nil {
		t.Fatal("expected unknown provider to fail")
	}
}
