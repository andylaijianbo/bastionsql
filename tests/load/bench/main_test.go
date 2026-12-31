package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestParseOptionsSeedRowsLowerBound(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "bastionsql")
	if err := os.WriteFile(bin, nil, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		rows string
		ok   bool
	}{{"100", false}, {"200", false}, {"201", true}, {"500", true}, {"", true}} {
		args := []string{"--pg-dsn=postgres://x", "--bin=" + bin}
		if tc.rows != "" {
			args = append(args, "--seed-rows="+tc.rows)
		}
		o, err := parseOptions(args)
		if tc.ok != (err == nil) {
			t.Fatalf("seed-rows %q: err=%v, want ok=%v", tc.rows, err, tc.ok)
		}
		if err != nil {
			if !strings.Contains(err.Error(), strconv.Itoa(minSeedRows)) {
				t.Fatalf("seed-rows %q: error should name the minimum: %v", tc.rows, err)
			}
			continue
		}
		// The page offset must be computable for every sequence number.
		for seq := int64(0); seq < 3; seq++ {
			if id := afterID(seq, o.seedRows); id < 0 {
				t.Fatalf("seed-rows %d: negative afterId %d", o.seedRows, id)
			}
		}
	}
}
