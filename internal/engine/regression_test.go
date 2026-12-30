package engine

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestResponseCacheLowOverrideDoesNotEvictOtherAPIs(t *testing.T) {
	rc := NewResponseCache(1024)
	now := time.Now().UTC()

	// Seed 20 entries for API "other" across shards.
	for i := 0; i < 20; i++ {
		key := "other:" + string(rune('a'+i))
		rc.Put(key, "other", ConsumeResponse{RawData: []byte(`[]`)}, time.Minute, 0, now)
	}
	// Insert 100 entries for API "tiny" with maxEntriesOverride = 64 (perAPI = 4).
	for i := 0; i < 100; i++ {
		key := "tiny:" + string(rune(i))
		rc.Put(key, "tiny", ConsumeResponse{RawData: []byte(`[]`)}, time.Minute, 64, now)
	}
	// All "other" entries must survive.
	for i := 0; i < 20; i++ {
		key := "other:" + string(rune('a'+i))
		if _, _, ok := rc.Get(key, now); !ok {
			t.Fatalf("expected unrelated API cache entry %q to survive tiny API override", key)
		}
	}
}

func TestResponseCacheDoContextDetachesWaiterFromFirstCallerCancel(t *testing.T) {
	rc := NewResponseCache(64)
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32

	fn := func() (ConsumeResponse, error) {
		calls.Add(1)
		close(started)
		<-release
		return ConsumeResponse{RawData: []byte(`[{"ok":true}]`)}, nil
	}

	ctxA, cancelA := context.WithCancel(context.Background())
	errChA := make(chan error, 1)
	go func() {
		_, _, _, err := rc.DoContext(ctxA, "k1", "api1", time.Minute, 0, fn)
		errChA <- err
	}()
	<-started

	errChB := make(chan error, 1)
	go func() {
		_, _, _, err := rc.DoContext(context.Background(), "k1", "api1", time.Minute, 0, fn)
		errChB <- err
	}()
	time.Sleep(20 * time.Millisecond)

	cancelA()
	if err := <-errChA; err == nil {
		t.Fatal("expected caller A to observe cancellation")
	}
	close(release)
	if err := <-errChB; err != nil {
		t.Fatalf("expected waiter B to succeed despite caller A cancel, got: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected singleflight fn called once, got %d", calls.Load())
	}
}

type countingDiscoveryStore struct {
	store.Store
	listCalls int
	getCalls  int
}

func (*countingDiscoveryStore) CatalogMutationSeq() uint64 { return 1 }
func (*countingDiscoveryStore) AccessMutationSeq() uint64  { return 1 }
func (*countingDiscoveryStore) EventBus() store.EventBus   { return nil }
func (s *countingDiscoveryStore) ListBindings(context.Context, store.BindingFilter) ([]store.AccessBindingRecord, error) {
	s.listCalls++
	return []store.AccessBindingRecord{{ID: "b1", ConsumerID: "c1", APIID: "api0", Environment: "prod"}}, nil
}
func (s *countingDiscoveryStore) GetBinding(context.Context, string, string, string) (*store.AccessBindingRecord, error) {
	s.getCalls++
	return nil, nil
}

func TestVisibleContractsBatchesBindingsAndCachesMisses(t *testing.T) {
	st := &countingDiscoveryStore{}
	cat := newCompiledCatalog(st)
	routes := []*CompiledRoute{
		{APIID: "api0", Environment: "prod", IR: &contract.CapabilityIR{APIID: "api0"}},
		{APIID: "api1", Environment: "prod", IR: &contract.CapabilityIR{APIID: "api1"}},
		{APIID: "api2", Environment: "prod", IR: &contract.CapabilityIR{APIID: "api2"}},
	}
	cat.snap.Store(&catalogSnapshot{seq: 1, builtAtNano: time.Now().UnixNano(), routes: routes})

	got, err := cat.VisibleContracts(context.Background(), "c1", "prod")
	if err != nil {
		t.Fatalf("VisibleContracts: %v", err)
	}
	if len(got) != 1 || got[0].IR.APIID != "api0" {
		t.Fatalf("unexpected visible contracts: %v", got)
	}
	if st.listCalls != 1 || st.getCalls != 0 {
		t.Fatalf("expected 1 batched ListBindings and 0 GetBinding calls, got list=%d get=%d", st.listCalls, st.getCalls)
	}
	// Follow-up single-route lookup for api1 must hit negative cache (0 DB calls).
	if _, ok := cat.VisibleContract(context.Background(), "c1", routes[1]); ok {
		t.Fatal("expected api1 to remain hidden")
	}
	if st.getCalls != 0 {
		t.Fatalf("expected negative binding cache hit, got %d GetBinding calls", st.getCalls)
	}
}
