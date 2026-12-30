package crypto_test

import (
	"bytes"
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
)

func TestKeyRingEncryptDecryptRotateAndFailClosed(t *testing.T) {
	kr, err := crypto.NewKeyRing("k1", []byte("initial-master-secret-32-bytes!"))
	if err != nil {
		t.Fatalf("NewKeyRing failed: %v", err)
	}

	plain := []byte(`{"host":"10.0.0.5","password":"s3cr3t-db-password"}`)
	env1, err := kr.Encrypt(plain)
	if err != nil {
		t.Fatalf("Encrypt failed: %v", err)
	}
	if !strings.HasPrefix(env1, "v1:k1:") {
		t.Fatalf("unexpected envelope prefix: %s", env1)
	}

	got, keyID, err := kr.Decrypt(env1)
	if err != nil || keyID != "k1" || !bytes.Equal(got, plain) {
		t.Fatalf("Decrypt mismatch: got=%q keyID=%s err=%v", got, keyID, err)
	}

	// Tampered ciphertext must fail closed
	tampered := env1[:len(env1)-4] + "AAAA"
	if _, _, err := kr.Decrypt(tampered); err == nil {
		t.Fatal("expected tampered envelope to fail decryption")
	}

	// Rotate to k2 and verify zero-downtime decrypt + re-encrypt
	if err := kr.RotateActive("k2", []byte("rotated-master-secret-32-bytes!")); err != nil {
		t.Fatalf("RotateActive failed: %v", err)
	}
	env2, changed, err := kr.ReEncrypt(env1)
	if err != nil || !changed || !strings.HasPrefix(env2, "v1:k2:") {
		t.Fatalf("ReEncrypt failed: env2=%s changed=%v err=%v", env2, changed, err)
	}

	got2, keyID2, err := kr.Decrypt(env2)
	if err != nil || keyID2 != "k2" || !bytes.Equal(got2, plain) {
		t.Fatalf("Decrypt after rotation failed: err=%v", err)
	}

	// Unknown keyID must fail closed
	krFresh, _ := crypto.NewKeyRing("k3", []byte("other"))
	if _, _, err := krFresh.Decrypt(env2); err == nil {
		t.Fatal("expected unknown keyID error")
	}
}
