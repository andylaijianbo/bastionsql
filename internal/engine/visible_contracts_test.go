package engine

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// listingStore returns a fixed binding list and counts single lookups.
type listingStore struct {
	store.Store
	bindings []store.AccessBindingRecord
	getCalls int
}

func (*listingStore) CatalogMutationSeq() uint64 { return 1 }
func (*listingStore) AccessMutationSeq() uint64  { return 1 }
func (*listingStore) EventBus() store.EventBus   { return nil }
func (s *listingStore) ListBindings(context.Context, store.BindingFilter) ([]store.AccessBindingRecord, error) {
	return s.bindings, nil
}
func (s *listingStore) GetBinding(context.Context, string, string, string) (*store.AccessBindingRecord, error) {
	s.getCalls++
	return nil, nil
}

func catalogWithRoutes(st store.Store, n int) (*CompiledCatalog, []*CompiledRoute) {
	cat := newCompiledCatalog(st)
	snap := &catalogSnapshot{seq: 1, builtAtNano: time.Now().UnixNano(), byAPIEnv: make(map[apiEnvKey]*CompiledRoute, n)}
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("api%05d", i)
		rt := &CompiledRoute{APIID: id, Environment: "prod", IR: &contract.CapabilityIR{APIID: id}}
		snap.routes = append(snap.routes, rt)
		snap.byAPIEnv[apiEnvKey{env: "prod", apiID: id}] = rt
	}
	cat.snap.Store(snap)
	return cat, snap.routes
}

func TestVisibleContractsFewBindingsKeepRouteOrder(t *testing.T) {
	past := time.Now().Add(-time.Hour)
	st := &listingStore{bindings: []store.AccessBindingRecord{
		{ID: "b9", ConsumerID: "c1", APIID: "api00009", Environment: "prod"},
		{ID: "b3", ConsumerID: "c1", APIID: "api00003", Environment: "prod"},
		{ID: "b7", ConsumerID: "c1", APIID: "api00007", Environment: "prod", ExpiresAt: &past},
		{ID: "b5", ConsumerID: "c1", APIID: "api00005", Environment: "prod", RevokedAt: &past},
		{ID: "bx", ConsumerID: "c1", APIID: "missing", Environment: "prod"},
		{ID: "b1", ConsumerID: "c1", APIID: "api00001", Environment: "prod"},
	}}
	cat, routes := catalogWithRoutes(st, 50)
	got, err := cat.VisibleContracts(context.Background(), "c1", "prod")
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, c := range got {
		ids = append(ids, c.IR.APIID)
	}
	if strings.Join(ids, ",") != "api00001,api00003,api00009" {
		t.Fatalf("visible = %v", ids)
	}
	// Single lookups after a listing resolve from it, bound or not.
	if _, ok := cat.VisibleContract(context.Background(), "c1", routes[3]); !ok {
		t.Fatal("api00003 should be visible")
	}
	if _, ok := cat.VisibleContract(context.Background(), "c1", routes[20]); ok {
		t.Fatal("api00020 should be hidden")
	}
	if st.getCalls != 0 {
		t.Fatalf("GetBinding calls = %d, want 0", st.getCalls)
	}
	// A binding event drops the listing.
	cat.handleEvent(store.DomainEvent{Type: "binding.changed"})
	_, _ = cat.VisibleContract(context.Background(), "c1", routes[20])
	if st.getCalls != 1 {
		t.Fatalf("after binding event GetBinding calls = %d, want 1", st.getCalls)
	}
}

func TestScopeMatcherMatchesScopeAllows(t *testing.T) {
	scopeSets := [][]string{nil, {}, {"none"}, {"*"}, {" API:Orders "}, {"api:orders:PROD"}, {"api:orders:prod:read"}, {"api:orders:prod:write"}, {"api:other", "api:orders:dev"}}
	for _, scopes := range scopeSets {
		m := NewScopeMatcher(scopes)
		for _, api := range []string{"orders", "ORDERS", "other"} {
			for _, env := range []string{"prod", "Prod", "dev"} {
				for _, se := range []string{"read", "READ", "write", "delete"} {
					want := scopeAllowsReference(scopes, api, env, se)
					if got := m.Allows(api, env, se); got != want {
						t.Errorf("scopes %q %s/%s/%s: matcher %v, reference %v", scopes, api, env, se, got, want)
					}
					if got := ScopeAllows(scopes, api, env, se); got != want {
						t.Errorf("scopes %q %s/%s/%s: ScopeAllows %v, reference %v", scopes, api, env, se, got, want)
					}
				}
			}
		}
	}
}

// scopeAllowsReference is the ScopeAllows implementation before the matcher.
func scopeAllowsReference(scopes []string, apiID, env, sideEffect string) bool {
	if len(scopes) == 0 {
		return true
	}
	verb := "read"
	if !strings.EqualFold(sideEffect, "read") {
		verb = "write"
	}
	for _, raw := range scopes {
		scope := strings.ToLower(strings.TrimSpace(raw))
		switch {
		case scope == "*",
			scope == "api:"+strings.ToLower(apiID),
			scope == "api:"+strings.ToLower(apiID)+":"+strings.ToLower(env),
			scope == "api:"+strings.ToLower(apiID)+":"+strings.ToLower(env)+":"+verb:
			return true
		}
	}
	return false
}

// BenchmarkVisibleContracts10kRoutes5Bindings measures discovery for a
// consumer with a few grants in a large catalog.
func BenchmarkVisibleContracts10kRoutes5Bindings(b *testing.B) {
	st := &listingStore{}
	for i := 0; i < 5; i++ {
		st.bindings = append(st.bindings, store.AccessBindingRecord{ID: fmt.Sprint(i), ConsumerID: "c1", APIID: fmt.Sprintf("api%05d", i*1999), Environment: "prod"})
	}
	cat, _ := catalogWithRoutes(st, 10_000)
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if got, err := cat.VisibleContracts(ctx, "c1", "prod"); err != nil || len(got) != 5 {
			b.Fatalf("got %d, %v", len(got), err)
		}
	}
}

func BenchmarkScopeMatcher(b *testing.B) {
	scopes := []string{"api:orders:prod:read", "api:customers:prod", "api:inventory"}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		m := NewScopeMatcher(scopes)
		for j := 0; j < 20; j++ {
			_ = m.Allows("customers", "prod", "read")
		}
	}
}
