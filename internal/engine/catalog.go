package engine

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/contract"
	"github.com/andylaijianbo/bastionsql/internal/engine/guardrails"
	"github.com/andylaijianbo/bastionsql/internal/kernel/environment"
	"github.com/andylaijianbo/bastionsql/internal/store"
)

const (
	catalogTTL      = 15 * time.Second
	maxCatalogCache = 4096
)

type routeKey struct{ env, method, path string }
type paramBucketKey struct {
	env, method string
	segCount    int
}
type apiEnvKey struct{ env, apiID string }
type bindingKey struct{ consumerID, apiID, env string }
type toolEnvKey struct{ env, toolName string }

type cachedConsumer struct {
	Consumer      *store.ConsumerRecord
	CredExpiresAt *time.Time
}

type CompiledRoute struct {
	APIID, Environment, Method, NormalizedPath string
	Segments, ParamNames                       []string
	ParamIndices                               []int
	Release                                    *store.ReleaseRecord
	Definition                                 contract.APIDefinition
	IR                                         *contract.CapabilityIR
}

type dsHint struct{ dialect, environment string }

type catalogSnapshot struct {
	seq, forceGen uint64
	builtAtNano   int64
	exact         map[routeKey]*CompiledRoute
	paramByLen    map[paramBucketKey][]*CompiledRoute
	byAPIEnv      map[apiEnvKey]*CompiledRoute
	byToolNameEnv map[toolEnvKey]*CompiledRoute
	routes        []*CompiledRoute
	dialectByDS   map[string]dsHint
}

type ttlEntry[T any] struct {
	val               T
	seq, gen, expNano uint64
}

type cacheMap[K comparable, V any] struct {
	mu    sync.RWMutex
	items map[K]ttlEntry[V]
}

func (m *cacheMap[K, V]) get(key K, now int64, seq, gen uint64) (V, bool) {
	var zero V
	m.mu.RLock()
	ent, ok := m.items[key]
	m.mu.RUnlock()
	if ok && ent.seq == seq && ent.gen == gen && uint64(now) < ent.expNano {
		return ent.val, true
	}
	return zero, false
}

func (m *cacheMap[K, V]) set(key K, val V, now int64, seq, gen uint64) {
	m.mu.Lock()
	if m.items == nil {
		m.items = make(map[K]ttlEntry[V], 64)
	}
	if len(m.items) >= maxCatalogCache {
		for k, ent := range m.items {
			if ent.seq != seq || ent.gen != gen || uint64(now) >= ent.expNano {
				delete(m.items, k)
			}
		}
		if len(m.items) >= maxCatalogCache {
			clear(m.items)
		}
	}
	m.items[key] = ttlEntry[V]{val: val, seq: seq, gen: gen, expNano: uint64(now + catalogTTL.Nanoseconds())}
	m.mu.Unlock()
}

func (m *cacheMap[K, V]) clear() {
	m.mu.Lock()
	clear(m.items)
	m.mu.Unlock()
}

type cachedBinding struct {
	binding *store.AccessBindingRecord
	found   bool
}

type CompiledCatalog struct {
	store         store.Store
	snap          atomic.Pointer[catalogSnapshot]
	buildMu       sync.Mutex
	forceGen      atomic.Uint64
	consumerCache cacheMap[string, cachedConsumer]
	consByIDCache cacheMap[string, *store.ConsumerRecord]
	accountCache  cacheMap[string, *store.AccountRecord]
	bindingCache  cacheMap[bindingKey, cachedBinding]
	oboCache      cacheMap[string, *guardrails.OBOIdentity]
	cancelSub     context.CancelFunc
	subWG         sync.WaitGroup
	responses     *ResponseCache
}

func newCompiledCatalog(st store.Store) *CompiledCatalog {
	// Set up every cache before the subscription can deliver its first event.
	c := &CompiledCatalog{store: st, responses: NewResponseCache(1024)}
	if st != nil && st.EventBus() != nil {
		subCtx, cancel := context.WithCancel(context.Background())
		if ch, err := st.EventBus().Subscribe(subCtx); err == nil && ch != nil {
			c.cancelSub = cancel
			c.subWG.Add(1)
			go func() {
				defer c.subWG.Done()
				for {
					select {
					case <-subCtx.Done():
						return
					case ev, ok := <-ch:
						if !ok {
							return
						}
						c.handleEvent(ev)
					}
				}
			}()
		} else {
			cancel()
		}
	}
	return c
}

func (c *CompiledCatalog) Close() error {
	if c.cancelSub != nil {
		c.cancelSub()
		c.subWG.Wait()
	}
	return nil
}

func (c *CompiledCatalog) storeSeq() uint64  { return c.store.CatalogMutationSeq() }
func (c *CompiledCatalog) accessSeq() uint64 { return c.store.AccessMutationSeq() }

func (c *CompiledCatalog) handleEvent(ev store.DomainEvent) {
	t := ev.Type
	switch {
	case strings.HasPrefix(t, "webhook."), strings.HasPrefix(t, "access_request."), strings.HasPrefix(t, "component."), strings.HasPrefix(t, "role."), strings.HasPrefix(t, "write_ticket."):
		return
	case strings.HasPrefix(t, "account."), strings.HasPrefix(t, "author_token."):
		c.oboCache.clear()
		c.accountCache.clear()
		return
	case strings.HasPrefix(t, "consumer."), strings.HasPrefix(t, "credential."):
		c.consumerCache.clear()
		c.consByIDCache.clear()
		c.bindingCache.clear()
		return
	case strings.HasPrefix(t, "binding."):
		c.bindingCache.clear()
		if ev.APIID != "" {
			c.PurgeResponses(ev.APIID)
		}
		return
	case strings.HasPrefix(t, "release."), strings.HasPrefix(t, "api."), strings.HasPrefix(t, "datasource."):
		c.forceGen.Add(1)
		c.snap.Store(nil)
		c.PurgeResponses(ev.APIID)
		return
	default:
		c.Invalidate()
	}
}

// PurgeResponses evicts one API's results, or all results when apiID is empty.
func (c *CompiledCatalog) PurgeResponses(apiID string) int {
	return c.responses.Purge(apiID)
}

func (c *CompiledCatalog) Invalidate() {
	c.forceGen.Add(1)
	c.snap.Store(nil)
	c.consumerCache.clear()
	c.consByIDCache.clear()
	c.accountCache.clear()
	c.bindingCache.clear()
	c.oboCache.clear()
	c.PurgeResponses("")
}

func (c *CompiledCatalog) snapshot(ctx context.Context) (*catalogSnapshot, error) {
	if c.store == nil {
		return &catalogSnapshot{}, nil
	}
	now, seq, gen := time.Now().UnixNano(), c.storeSeq(), c.forceGen.Load()
	if cur := c.snap.Load(); cur != nil && cur.seq == seq && cur.forceGen == gen && now-cur.builtAtNano < catalogTTL.Nanoseconds() {
		return cur, nil
	}
	c.buildMu.Lock()
	defer c.buildMu.Unlock()
	now, seq, gen = time.Now().UnixNano(), c.storeSeq(), c.forceGen.Load()
	if cur := c.snap.Load(); cur != nil && cur.seq == seq && cur.forceGen == gen && now-cur.builtAtNano < catalogTTL.Nanoseconds() {
		return cur, nil
	}

	releases, err := c.store.ListActiveReleases(ctx)
	if err != nil {
		return nil, err
	}
	dsList, err := c.store.ListDatasources(ctx)
	if err != nil {
		return nil, err
	}
	dsHints := make(map[string]dsHint, len(dsList))
	for _, ds := range dsList {
		dsHints[ds.ID] = dsHint{dialect: ds.Dialect, environment: environment.Default(ds.Environment)}
	}
	s := &catalogSnapshot{
		seq: seq, forceGen: gen, builtAtNano: now,
		exact:         make(map[routeKey]*CompiledRoute, len(releases)),
		paramByLen:    make(map[paramBucketKey][]*CompiledRoute),
		byAPIEnv:      make(map[apiEnvKey]*CompiledRoute, len(releases)),
		byToolNameEnv: make(map[toolEnvKey]*CompiledRoute, len(releases)*2),
		routes:        make([]*CompiledRoute, 0, len(releases)),
		dialectByDS:   dsHints,
	}
	for i := range releases {
		rel := releases[i]
		def, ir, err := contract.CompileStored(rel.APIID, rel.DefinitionJSON)
		if err != nil {
			continue
		}
		env, method := environment.Default(rel.Environment), strings.ToUpper(strings.TrimSpace(ir.Method))
		if method == "" {
			method = "GET"
		}
		normPath := strings.Trim(strings.TrimSpace(ir.Path), "/")
		var segs, paramNames []string
		var paramIdx []int
		if normPath != "" {
			segs = strings.Split(normPath, "/")
			for idx, seg := range segs {
				if strings.HasPrefix(seg, ":") && len(seg) > 1 {
					paramIdx, paramNames = append(paramIdx, idx), append(paramNames, seg[1:])
				} else if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") && len(seg) > 2 {
					paramIdx, paramNames = append(paramIdx, idx), append(paramNames, seg[1:len(seg)-1])
				}
			}
		}
		rt := &CompiledRoute{
			APIID: rel.APIID, Environment: env, Method: method, NormalizedPath: normPath,
			Segments: segs, ParamIndices: paramIdx, ParamNames: paramNames, Release: &rel, Definition: def, IR: ir,
		}
		s.routes = append(s.routes, rt)
		s.byAPIEnv[apiEnvKey{env: env, apiID: rel.APIID}] = rt
		if ir.ToolName != "" {
			s.byToolNameEnv[toolEnvKey{env: env, toolName: ir.ToolName}] = rt
		}
		s.byToolNameEnv[toolEnvKey{env: env, toolName: rel.APIID}] = rt
		if len(paramIdx) == 0 {
			s.exact[routeKey{env: env, method: method, path: normPath}] = rt
		} else {
			k := paramBucketKey{env: env, method: method, segCount: len(segs)}
			s.paramByLen[k] = append(s.paramByLen[k], rt)
		}
	}
	for _, list := range s.paramByLen {
		if len(list) > 1 {
			sort.Slice(list, func(i, j int) bool {
				if len(list[i].ParamIndices) != len(list[j].ParamIndices) {
					return len(list[i].ParamIndices) < len(list[j].ParamIndices)
				}
				return list[i].NormalizedPath < list[j].NormalizedPath
			})
		}
	}
	c.snap.Store(s)
	return s, nil
}

func (c *CompiledCatalog) MatchRoute(ctx context.Context, method, rawPath, env string) (*CompiledRoute, map[string]string, error) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return nil, nil, err
	}
	env, m, norm := environment.Default(env), strings.ToUpper(strings.TrimSpace(method)), strings.Trim(rawPath, "/")
	if rt, ok := s.exact[routeKey{env: env, method: m, path: norm}]; ok {
		return rt, nil, nil
	}
	var segs []string
	if norm != "" {
		segs = strings.Split(norm, "/")
	}
	for _, rt := range s.paramByLen[paramBucketKey{env: env, method: m, segCount: len(segs)}] {
		if params := matchSegments(rt, segs); params != nil {
			return rt, params, nil
		}
	}
	return nil, nil, nil
}

// AllowedMethods returns the active HTTP methods routed to rawPath in env,
// including HEAD whenever GET is allowed. It lets the data plane answer a
// wrong-method request with 405 and an Allow header instead of 404.
func (c *CompiledCatalog) AllowedMethods(ctx context.Context, rawPath, env string) ([]string, error) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return nil, err
	}
	env, norm := environment.Default(env), strings.Trim(rawPath, "/")
	var segs []string
	if norm != "" {
		segs = strings.Split(norm, "/")
	}
	seen := map[string]bool{}
	var methods []string
	for _, rt := range s.routes {
		if rt.Environment != env || len(rt.Segments) != len(segs) {
			continue
		}
		matched := rt.NormalizedPath == norm
		if !matched && len(rt.ParamIndices) > 0 {
			matched = segmentsMatch(rt, segs)
		}
		if matched && !seen[rt.Method] {
			seen[rt.Method] = true
			methods = append(methods, rt.Method)
		}
	}
	if seen[http.MethodGet] && !seen[http.MethodHead] {
		methods = append(methods, http.MethodHead)
	}
	sort.Strings(methods)
	return methods, nil
}

func segmentsMatch(rt *CompiledRoute, reqSegs []string) bool {
	if len(rt.Segments) != len(reqSegs) {
		return false
	}
	for i, seg := range rt.Segments {
		if !strings.HasPrefix(seg, ":") && !(strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}")) && seg != reqSegs[i] {
			return false
		}
	}
	return true
}

func matchSegments(rt *CompiledRoute, reqSegs []string) map[string]string {
	if len(rt.Segments) != len(reqSegs) {
		return nil
	}
	pCursor := 0
	var params map[string]string
	for i, tpl := range rt.Segments {
		if pCursor < len(rt.ParamIndices) && rt.ParamIndices[pCursor] == i {
			if params == nil {
				params = make(map[string]string, len(rt.ParamNames))
			}
			params[rt.ParamNames[pCursor]] = reqSegs[i]
			pCursor++
		} else if tpl != reqSegs[i] {
			return nil
		}
	}
	return params
}

func (c *CompiledCatalog) GetByAPIEnv(ctx context.Context, apiID, env string) (*CompiledRoute, error) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return nil, err
	}
	return s.byAPIEnv[apiEnvKey{env: environment.Default(env), apiID: apiID}], nil
}

func (c *CompiledCatalog) GetByToolNameEnv(ctx context.Context, toolName, env string) (*CompiledRoute, error) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return nil, err
	}
	return s.byToolNameEnv[toolEnvKey{env: environment.Default(env), toolName: toolName}], nil
}

// Reload refreshes the shared HTTP and MCP snapshot after seeding.
func (c *CompiledCatalog) Reload(ctx context.Context) error {
	c.Invalidate()
	_, err := c.snapshot(ctx)
	return err
}

// VisibleContracts projects discovery results. An empty filter spans environments.
// A failed snapshot fails discovery; a missing or unreadable grant hides only its route.
func (c *CompiledCatalog) VisibleContracts(ctx context.Context, consumerID, env string) ([]contract.EffectiveContract, error) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return nil, err
	}
	env = environment.Normalize(env)
	now, seq, gen := time.Now(), c.accessSeq(), c.forceGen.Load()
	nowNano := now.UnixNano()
	// Batch-load active bindings in one query to avoid R-B negative DB lookups.
	var byKey map[bindingKey]*store.AccessBindingRecord
	if c.store != nil {
		bindings, bErr := c.store.ListBindings(ctx, store.BindingFilter{ConsumerID: consumerID, Environment: env})
		if bErr == nil {
			byKey = make(map[bindingKey]*store.AccessBindingRecord, len(bindings))
			for i := range bindings {
				b := &bindings[i]
				if b.RevokedAt != nil {
					continue
				}
				k := bindingKey{consumerID: b.ConsumerID, apiID: b.APIID, env: environment.Default(b.Environment)}
				byKey[k] = b
				c.bindingCache.set(k, cachedBinding{binding: b, found: true}, nowNano, seq, gen)
			}
		}
	}
	out := make([]contract.EffectiveContract, 0, len(s.routes))
	for _, rt := range s.routes {
		if env != "" && rt.Environment != env {
			continue
		}
		if rt == nil || rt.IR == nil {
			continue
		}
		if byKey != nil {
			k := bindingKey{consumerID: consumerID, apiID: rt.APIID, env: rt.Environment}
			b := byKey[k]
			if !b.ActiveAt(now) {
				c.bindingCache.set(k, cachedBinding{found: false}, nowNano, seq, gen)
				continue
			}
			out = append(out, contract.ProjectEffectiveFields(rt.IR, rt.Environment, b.AllowedFields, b.RateLimitPerMin))
			continue
		}
		if eff, ok := c.VisibleContract(ctx, consumerID, rt); ok {
			out = append(out, eff)
		}
	}
	return out, nil
}

func (c *CompiledCatalog) VisibleContract(ctx context.Context, consumerID string, rt *CompiledRoute) (contract.EffectiveContract, bool) {
	if rt == nil || rt.IR == nil {
		return contract.EffectiveContract{}, false
	}
	b, err := c.getBindingCached(ctx, consumerID, rt.APIID, rt.Environment)
	if err != nil || !b.ActiveAt(time.Now()) {
		return contract.EffectiveContract{}, false
	}
	return contract.ProjectEffectiveFields(rt.IR, rt.Environment, b.AllowedFields, b.RateLimitPerMin), true
}

func (c *CompiledCatalog) GetDialectHint(ctx context.Context, dsID string) (string, string, bool) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return "", "", false
	}
	h, ok := s.dialectByDS[dsID]
	return h.dialect, h.environment, ok
}

func (c *CompiledCatalog) authenticateConsumerCached(ctx context.Context, secretHash string) (cachedConsumer, error) {
	now, seq, gen := time.Now().UnixNano(), c.accessSeq(), c.forceGen.Load()
	if ent, ok := c.consumerCache.get(secretHash, now, seq, gen); ok {
		if ent.CredExpiresAt != nil && !ent.CredExpiresAt.After(time.Now().UTC()) {
			c.consumerCache.mu.Lock()
			delete(c.consumerCache.items, secretHash)
			c.consumerCache.mu.Unlock()
		} else {
			return ent, nil
		}
	}
	cons, credExp, err := c.store.AuthenticateConsumerCredential(ctx, secretHash)
	if err != nil || cons == nil {
		return cachedConsumer{}, err
	}
	cc := cachedConsumer{Consumer: cons, CredExpiresAt: credExp}
	c.consumerCache.set(secretHash, cc, now, seq, gen)
	return cc, nil
}

func (c *CompiledCatalog) getConsumerByIDCached(ctx context.Context, consumerID string) (*store.ConsumerRecord, error) {
	now, seq, gen := time.Now().UnixNano(), c.accessSeq(), c.forceGen.Load()
	if ent, ok := c.consByIDCache.get(consumerID, now, seq, gen); ok {
		return ent, nil
	}
	cons, err := c.store.GetConsumer(ctx, consumerID)
	if err != nil {
		return nil, err
	}
	c.consByIDCache.set(consumerID, cons, now, seq, gen)
	return cons, nil
}

func (c *CompiledCatalog) getAccountCached(ctx context.Context, accountID string) (*store.AccountRecord, error) {
	now, seq, gen := time.Now().UnixNano(), c.accessSeq(), c.forceGen.Load()
	if ent, ok := c.accountCache.get(accountID, now, seq, gen); ok {
		return ent, nil
	}
	acc, err := c.store.GetAccount(ctx, accountID)
	if err != nil {
		return nil, err
	}
	c.accountCache.set(accountID, acc, now, seq, gen)
	return acc, nil
}

func (c *CompiledCatalog) getBindingCached(ctx context.Context, consumerID, apiID, env string) (*store.AccessBindingRecord, error) {
	env = environment.Default(env)
	key, now, seq, gen := bindingKey{consumerID: consumerID, apiID: apiID, env: env}, time.Now().UnixNano(), c.accessSeq(), c.forceGen.Load()
	if ent, ok := c.bindingCache.get(key, now, seq, gen); ok {
		if !ent.found || ent.binding == nil {
			return nil, nil
		}
		if !ent.binding.ActiveAt(time.Now()) {
			c.bindingCache.mu.Lock()
			delete(c.bindingCache.items, key)
			c.bindingCache.mu.Unlock()
		} else {
			return ent.binding, nil
		}
	}
	b, err := c.store.GetBinding(ctx, consumerID, apiID, env)
	if err != nil {
		return nil, err
	}
	if b == nil || b.RevokedAt != nil {
		c.bindingCache.set(key, cachedBinding{found: false}, now, seq, gen)
		return nil, nil
	}
	c.bindingCache.set(key, cachedBinding{binding: b, found: true}, now, seq, gen)
	return b, nil
}

func (c *CompiledCatalog) GetOBOAuthorCached(tokenHash string) (*guardrails.OBOIdentity, bool) {
	return c.oboCache.get(tokenHash, time.Now().UnixNano(), c.accessSeq(), c.forceGen.Load())
}

func (c *CompiledCatalog) SetOBOAuthorCached(tokenHash string, ident *guardrails.OBOIdentity) {
	if ident == nil {
		return
	}
	cp := *ident
	c.oboCache.set(tokenHash, &cp, time.Now().UnixNano(), c.accessSeq(), c.forceGen.Load())
}
