package engine

import (
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
)

const respCacheShards = 16

type respCacheItem struct {
	key        string
	apiID      string
	resp       ConsumeResponse
	insertedAt time.Time
	expiresAt  time.Time
}

type respCacheShard struct {
	mu       sync.Mutex
	entries  map[string]*list.Element
	lru      *list.List
	maxCap   int
	sfMu     sync.Mutex
	inflight map[string]*respInflight
}

type respInflight struct {
	done chan struct{}
	resp ConsumeResponse
	err  error
}

// ResponseCache provides bounded 16-shard LRU + TTL response caching with sharded singleflight coalescing.
type ResponseCache struct {
	shards [respCacheShards]respCacheShard
}

func NewResponseCache(maxEntries int) *ResponseCache {
	if maxEntries <= 0 {
		maxEntries = 1024
	}
	per := max((maxEntries+respCacheShards-1)/respCacheShards, 16)
	rc := &ResponseCache{}
	for i := range rc.shards {
		rc.shards[i] = respCacheShard{
			entries:  make(map[string]*list.Element, per),
			lru:      list.New(),
			maxCap:   per,
			inflight: make(map[string]*respInflight),
		}
	}
	return rc
}

func cacheShardIndex(key string) int {
	return hash.ShardIndex(key, respCacheShards-1)
}

func (rc *ResponseCache) Get(key string, now time.Time) (ConsumeResponse, int, bool) {
	if rc == nil {
		return ConsumeResponse{}, 0, false
	}
	sh := &rc.shards[cacheShardIndex(key)]
	sh.mu.Lock()
	defer sh.mu.Unlock()
	el, ok := sh.entries[key]
	if !ok {
		return ConsumeResponse{}, 0, false
	}
	it := el.Value.(*respCacheItem)
	if !now.Before(it.expiresAt) {
		sh.lru.Remove(el)
		delete(sh.entries, key)
		return ConsumeResponse{}, 0, false
	}
	sh.lru.MoveToFront(el)
	age := int(now.Sub(it.insertedAt).Seconds())
	if age < 0 {
		age = 0
	}
	return it.resp, age, true
}

func (rc *ResponseCache) Put(key, apiID string, resp ConsumeResponse, ttl time.Duration, maxEntriesOverride int, now time.Time) {
	if rc == nil || ttl <= 0 {
		return
	}
	sh := &rc.shards[cacheShardIndex(key)]
	perAPI := 0
	if maxEntriesOverride > 0 {
		perAPI = max((maxEntriesOverride+respCacheShards-1)/respCacheShards, 4)
	}
	stored := resp
	stored.RawData = append([]byte(nil), resp.RawData...)
	stored.Data = nil
	stored.RateLimit = nil

	sh.mu.Lock()
	defer sh.mu.Unlock()
	if el, exists := sh.entries[key]; exists {
		it := el.Value.(*respCacheItem)
		it.apiID, it.resp, it.insertedAt, it.expiresAt = apiID, stored, now, now.Add(ttl)
		sh.lru.MoveToFront(el)
		return
	}
	if perAPI > 0 {
		apiCount := 0
		for _, el := range sh.entries {
			if el.Value.(*respCacheItem).apiID == apiID {
				apiCount++
			}
		}
		for el := sh.lru.Back(); el != nil && apiCount >= perAPI; {
			prev := el.Prev()
			old := el.Value.(*respCacheItem)
			if old.apiID == apiID {
				sh.lru.Remove(el)
				delete(sh.entries, old.key)
				apiCount--
			}
			el = prev
		}
	}
	for sh.lru.Len() >= sh.maxCap {
		back := sh.lru.Back()
		if back == nil {
			break
		}
		old := back.Value.(*respCacheItem)
		sh.lru.Remove(back)
		delete(sh.entries, old.key)
	}
	el := sh.lru.PushFront(&respCacheItem{key: key, apiID: apiID, resp: stored, insertedAt: now, expiresAt: now.Add(ttl)})
	sh.entries[key] = el
}

func (rc *ResponseCache) Purge(apiID string) int {
	if rc == nil {
		return 0
	}
	removed := 0
	for i := range rc.shards {
		sh := &rc.shards[i]
		sh.mu.Lock()
		if apiID == "" {
			removed += len(sh.entries)
			sh.entries = make(map[string]*list.Element, sh.maxCap)
			sh.lru.Init()
		} else {
			for k, el := range sh.entries {
				if el.Value.(*respCacheItem).apiID == apiID {
					sh.lru.Remove(el)
					delete(sh.entries, k)
					removed++
				}
			}
		}
		sh.mu.Unlock()
	}
	return removed
}

// Do executes fn at most once concurrently per cache key when cache misses occur.
func (rc *ResponseCache) Do(key, apiID string, ttl time.Duration, maxEntries int, fn func() (ConsumeResponse, error)) (ConsumeResponse, bool, int, error) {
	return rc.DoContext(context.Background(), key, apiID, ttl, maxEntries, fn)
}

// DoContext behaves like Do while honoring ctx cancellation for coalesced waiters.
func (rc *ResponseCache) DoContext(ctx context.Context, key, apiID string, ttl time.Duration, maxEntries int, fn func() (ConsumeResponse, error)) (ConsumeResponse, bool, int, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	now := time.Now().UTC()
	if hit, age, ok := rc.Get(key, now); ok {
		return hit, true, age, nil
	}
	sh := &rc.shards[cacheShardIndex(key)]
	sh.sfMu.Lock()
	if call, ok := sh.inflight[key]; ok {
		sh.sfMu.Unlock()
		select {
		case <-call.done:
			if call.err != nil {
				return ConsumeResponse{}, false, 0, call.err
			}
			return call.resp, true, 0, nil
		case <-ctx.Done():
			return ConsumeResponse{}, false, 0, ctx.Err()
		}
	}
	call := &respInflight{done: make(chan struct{})}
	sh.inflight[key] = call
	sh.sfMu.Unlock()

	go func() {
		var resp ConsumeResponse
		var err error
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("response cache producer panic: %v", r)
			}
			call.resp, call.err = resp, err
			sh.sfMu.Lock()
			delete(sh.inflight, key)
			sh.sfMu.Unlock()
			close(call.done)
		}()
		resp, err = fn()
		if err == nil {
			rc.Put(key, apiID, resp, ttl, maxEntries, time.Now().UTC())
		}
	}()

	select {
	case <-call.done:
		return call.resp, false, 0, call.err
	case <-ctx.Done():
		return ConsumeResponse{}, false, 0, ctx.Err()
	}
}

func buildResponseCacheKey(apiID, env string, releaseNo int, defHash, paramHash, oboID, oboDept, oboRegion string, explicitFields bool, allowedFields []string, effFields []string, reqFields []string, pageSize, maxRows, maxBytes int) string {
	h := sha256.New()
	write := func(s string) {
		_, _ = h.Write([]byte(s))
		_, _ = h.Write([]byte{0})
	}
	write(apiID)
	write(env)
	write(strconv.Itoa(releaseNo))
	write(defHash)
	write(paramHash)
	write(oboID)
	write(oboDept)
	write(oboRegion)
	if explicitFields {
		write("explicit:1")
	} else {
		write("explicit:0")
	}
	write(strings.Join(allowedFields, ","))
	write(strings.Join(effFields, ","))
	write(strings.Join(reqFields, ","))
	write(strconv.Itoa(pageSize))
	write("maxRows:" + strconv.Itoa(maxRows))
	write(strconv.Itoa(maxBytes))
	return hex.EncodeToString(h.Sum(nil))
}
