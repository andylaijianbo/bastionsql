package crypto_test

import (
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
)

func BenchmarkKeyRingEncryptDecrypt(b *testing.B) {
	kr, err := crypto.NewKeyRing("k1", []byte("initial-master-secret-32-bytes!"))
	if err != nil {
		b.Fatal(err)
	}
	plain := []byte(`{"host":"10.0.0.5","port":5432,"database":"commerce","user":"app","password":"s3cr3t-db-password"}`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		enc, err := kr.Encrypt(plain)
		if err != nil {
			b.Fatal(err)
		}
		if _, _, err := kr.Decrypt(enc); err != nil {
			b.Fatal(err)
		}
	}
}
