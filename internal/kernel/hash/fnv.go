package hash

// ShardIndex returns a deterministic FNV-1a 32-bit shard index in [0, mask]
// for power-of-two shard counts (mask = shardCount - 1). It hashes the full key
// so long keys sharing a common prefix (such as wrapped SQL SELECTs) spread
// evenly across shards instead of contending on one shard's lock.
func ShardIndex(key string, mask uint32) int {
	var h uint32 = 2166136261
	for i := 0; i < len(key); i++ {
		h = (h ^ uint32(key[i])) * 16777619
	}
	return int(h & mask)
}
