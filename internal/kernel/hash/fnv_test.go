package hash

import (
	"strings"
	"testing"
)

func TestShardIndexSpreadsSharedPrefixKeys(t *testing.T) {
	prefix := "SELECT TOP (50) * FROM (\n" + strings.Repeat("/* shared wrapper prefix */ ", 5)
	seen := map[int]int{}
	for i := 0; i < 512; i++ {
		// Keys differing only in a suffix after byte 64 must not all land on one shard.
		k := prefix + strings.Repeat("a", 40) + string(rune('A'+i%26)) + string(rune('a'+i/26))
		idx := ShardIndex(k, 15)
		if idx < 0 || idx > 15 {
			t.Fatalf("shard %d out of range", idx)
		}
		seen[idx]++
	}
	if len(seen) < 12 {
		t.Fatalf("keys with shared 64-byte prefix concentrated on %d/16 shards", len(seen))
	}
}
