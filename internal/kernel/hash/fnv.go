package hash

// ShardIndex returns a deterministic FNV-1a 32-bit shard index in [0, mask]
// for power-of-two shard counts (mask = shardCount - 1). It inspects at most
// the first 64 bytes to stay bounded on long cache keys.
func ShardIndex(key string, mask uint32) int {
	var h uint32 = 2166136261
	n := len(key)
	if n > 64 {
		n = 64
	}
	for i := 0; i < n; i++ {
		h = (h ^ uint32(key[i])) * 16777619
	}
	return int(h & mask)
}
