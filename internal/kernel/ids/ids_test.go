package ids

import (
	"strings"
	"testing"
)

func TestHexLengthAndUniqueness(t *testing.T) {
	seen := make(map[string]bool)
	for i := 0; i < 100; i++ {
		v := Hex(16)
		if len(v) != 32 {
			t.Fatalf("Hex(16) length = %d, want 32", len(v))
		}
		if strings.ToLower(v) != v {
			t.Fatalf("Hex(16) = %q, want lowercase", v)
		}
		if seen[v] {
			t.Fatalf("duplicate value %q", v)
		}
		seen[v] = true
	}
}

func TestNewPrefixes(t *testing.T) {
	v := New("evt_", 8)
	if !strings.HasPrefix(v, "evt_") || len(v) != len("evt_")+16 {
		t.Fatalf("New(evt_, 8) = %q, want prefix plus 16 hex chars", v)
	}
}
