package hash_test

import (
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
)

func BenchmarkCanonicalJSON(b *testing.B) {
	payload := map[string]any{
		"status":  "paid",
		"region":  "cn-east",
		"limit":   50,
		"filters": map[string]any{"minTotal": 100, "currency": "USD", "tags": []string{"vip", "fast"}},
	}
	key := []byte("0123456789abcdef0123456789abcdef")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		raw, err := hash.CanonicalJSON(payload)
		if err != nil {
			b.Fatal(err)
		}
		_ = hash.HMACSHA256Hex(key, raw)
	}
}
