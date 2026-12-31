package engine

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
)

// replicaStore models a data-plane replica: its AccessMutationSeq never moves
// because revocations are written by another process, and access lookups
// return whatever the test currently stores. A read can be held between the
// moment it reads the store and the moment it returns, so a revocation event
// can land while the pre-revocation result is in flight.
type replicaStore struct {
	store.Store
	binding atomic.Pointer[store.AccessBindingRecord]
	account atomic.Pointer[store.AccountRecord]

	mu      sync.Mutex
	hold    chan struct{} // non-nil: the next lookup blocks until it is closed
	entered chan struct{} // closed once the held lookup has read its result
}

func (s *replicaStore) AccessMutationSeq() uint64 { return 7 }
func (s *replicaStore) EventBus() store.EventBus  { return nil }

// holdNext makes the next lookup block after reading its result. It returns
// a channel closed when that lookup is held, and a release function.
func (s *replicaStore) holdNext() (entered <-chan struct{}, release func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hold, s.entered = make(chan struct{}), make(chan struct{})
	hold := s.hold
	return s.entered, func() { close(hold) }
}

func (s *replicaStore) wait() {
	s.mu.Lock()
	hold, entered := s.hold, s.entered
	s.hold, s.entered = nil, nil
	s.mu.Unlock()
	if hold != nil {
		close(entered)
		<-hold
	}
}

func (s *replicaStore) GetBinding(context.Context, string, string, string) (*store.AccessBindingRecord, error) {
	b := s.binding.Load()
	s.wait()
	return b, nil
}

func (s *replicaStore) ListBindings(context.Context, store.BindingFilter) ([]store.AccessBindingRecord, error) {
	var out []store.AccessBindingRecord
	if b := s.binding.Load(); b != nil {
		out = append(out, *b)
	}
	s.wait()
	return out, nil
}

func (s *replicaStore) GetAccount(context.Context, string) (*store.AccountRecord, error) {
	a := s.account.Load()
	s.wait()
	return a, nil
}

func newReplicaCatalog(t *testing.T) (*CompiledCatalog, *replicaStore) {
	t.Helper()
	ctx := context.Background()
	kr, _ := crypto.NewKeyRing("k1", []byte("engine-cache-secret-32-bytes!!!!"))
	base, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("engine-cache-hmac-32-bytes-len!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = base.Close() })
	rs := &replicaStore{Store: base}
	c := newCompiledCatalog(rs)
	t.Cleanup(func() { _ = c.Close() })
	return c, rs
}

// revokeDuring runs read while the store is held after reading the
// pre-revocation value, revokes and delivers ev in that window, then lets
// read finish (and write its result back to the cache).
func revokeDuring(t *testing.T, c *CompiledCatalog, rs *replicaStore, ev store.DomainEvent, revoke func(), read func()) {
	t.Helper()
	entered, release := rs.holdNext()
	done := make(chan struct{})
	go func() { defer close(done); read() }()
	<-entered
	revoke()
	c.handleEvent(ev)
	release()
	<-done
}

func TestBindingRevocationEventDefeatsInFlightCacheRefill(t *testing.T) {
	ctx := context.Background()
	c, rs := newReplicaCatalog(t)
	rs.binding.Store(&store.AccessBindingRecord{ID: "b1", ConsumerID: "c1", APIID: "orders", Environment: "prod"})

	revokeDuring(t, c, rs, store.DomainEvent{Type: "binding.revoked", APIID: "orders"},
		func() { rs.binding.Store(nil) },
		func() { _, _ = c.getBindingCached(ctx, "c1", "orders", "prod") })

	if b, err := c.getBindingCached(ctx, "c1", "orders", "prod"); err != nil || b != nil {
		t.Fatalf("revoked binding still served from cache: %+v err=%v", b, err)
	}
}

func TestBindingRevocationEventDefeatsInFlightListingRefill(t *testing.T) {
	ctx := context.Background()
	c, rs := newReplicaCatalog(t)
	rs.binding.Store(&store.AccessBindingRecord{ID: "b1", ConsumerID: "c1", APIID: "orders", Environment: "prod"})

	revokeDuring(t, c, rs, store.DomainEvent{Type: "binding.revoked", APIID: "orders"},
		func() { rs.binding.Store(nil) },
		func() { _, _ = c.VisibleContracts(ctx, "c1", "prod") })

	if b, err := c.getBindingCached(ctx, "c1", "orders", "prod"); err != nil || b != nil {
		t.Fatalf("revoked binding still served from the cached listing: %+v err=%v", b, err)
	}
}

func TestAccountRevocationEventDefeatsInFlightCacheRefill(t *testing.T) {
	ctx := context.Background()
	c, rs := newReplicaCatalog(t)
	rs.account.Store(&store.AccountRecord{ID: "alice", Status: store.StatusActive})

	revokeDuring(t, c, rs, store.DomainEvent{Type: store.AuditTokenRevoked},
		func() { rs.account.Store(&store.AccountRecord{ID: "alice", Status: "disabled"}) },
		func() { _, _ = c.getAccountCached(ctx, "alice") })

	if a, err := c.getAccountCached(ctx, "alice"); err != nil || a == nil || a.Status != "disabled" {
		t.Fatalf("pre-revocation account still served from cache: %+v err=%v", a, err)
	}
}

func TestOBORevocationDuringResolveIsNotCached(t *testing.T) {
	c, _ := newReplicaCatalog(t)
	entered, release := make(chan struct{}), make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = c.oboAuthorCached("tok", func() (*guardrails.OBOIdentity, error) {
			close(entered)
			<-release
			return &guardrails.OBOIdentity{AccountID: "alice"}, nil
		})
	}()
	<-entered
	c.handleEvent(store.DomainEvent{Type: "author_token.revoked"})
	close(release)
	<-done

	resolved := false
	ident, err := c.oboAuthorCached("tok", func() (*guardrails.OBOIdentity, error) {
		resolved = true
		return nil, nil
	})
	if err != nil || ident != nil || !resolved {
		t.Fatalf("identity resolved before revocation was served from cache: %+v resolved=%v err=%v", ident, resolved, err)
	}
}

// TestCredentialCreatedEventIsScopedToAccessCaches checks the event a new
// consumer credential publishes: it is an access event (bumps
// AccessMutationSeq, drops cached consumers) and does not fall through to the
// catch-all that empties every API's cached responses.
func TestCredentialCreatedEventIsScopedToAccessCaches(t *testing.T) {
	ctx := context.Background()
	c, rs := newReplicaCatalog(t)
	base := rs.Store
	if err := base.UpsertConsumer(ctx, store.ConsumerRecord{ID: "c1", Name: "c1", Kind: "agent", Status: store.StatusActive}); err != nil {
		t.Fatal(err)
	}
	subCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	events, err := base.EventBus().Subscribe(subCtx)
	if err != nil {
		t.Fatal(err)
	}

	seqBefore := base.AccessMutationSeq()
	if err := base.CreateConsumerCredential(ctx, store.ConsumerCredentialRecord{ID: "cc1", ConsumerID: "c1", Name: "k", Prefix: "bsql_c_x", SecretHash: "h"}); err != nil {
		t.Fatal(err)
	}
	if got := base.AccessMutationSeq(); got <= seqBefore {
		t.Fatalf("AccessMutationSeq did not advance: %d -> %d", seqBefore, got)
	}
	var ev store.DomainEvent
	for ev.Type == "" || ev.Type == "consumer.upserted" {
		select {
		case ev = <-events:
		case <-time.After(5 * time.Second):
			t.Fatal("no event published for the new credential")
		}
	}
	if ev.Type != "consumer.credential_created" {
		t.Fatalf("credential creation published %q, want consumer.credential_created", ev.Type)
	}

	c.responses.Put("k", "orders", ConsumeResponse{}, time.Minute, 0, time.Now())
	c.consByIDCache.set("c1", &store.ConsumerRecord{ID: "c1"}, time.Now().UnixNano(), 0, 0)
	c.handleEvent(ev)
	if _, _, ok := c.responses.Get("k", time.Now()); !ok {
		t.Fatal("credential event emptied the response cache")
	}
	if len(c.consByIDCache.items) != 0 {
		t.Fatal("credential event left cached consumers in place")
	}
}
