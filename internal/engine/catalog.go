package engine

import (
	"context"
	"encoding/json"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	"github.com/bastionsql/bastionsql/internal/store"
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

type CachedConsumer struct {
	Consumer        *store.ConsumerRecord
	CredExpiresAt   *time.Time
	AllowedPrefixes []netip.Prefix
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

type CompiledCatalog struct {
	store           store.Store
	snap            atomic.Pointer[catalogSnapshot]
	buildMu         sync.Mutex
	forceGen        atomic.Uint64
	consumerCache   cacheMap[string, CachedConsumer]
	bindingCache    cacheMap[bindingKey, *store.AccessBindingRecord]
	openAPICache    cacheMap[apiEnvKey, []byte]
	oboCache        cacheMap[string, *guardrails.OBOIdentity]
	cancelSub       context.CancelFunc
	subWG           sync.WaitGroup
	onInvalidate    func()
	onInvalidateAPI func(apiID string)
}

func NewCompiledCatalog(st store.Store) *CompiledCatalog {
	c := &CompiledCatalog{store: st}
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

func (c *CompiledCatalog) storeSeq() uint64 {
	if dp, ok := c.store.(interface{ DataMutationSeq() uint64 }); ok {
		return dp.DataMutationSeq()
	}
	if mp, ok := c.store.(interface{ MutationSeq() uint64 }); ok {
		return mp.MutationSeq()
	}
	return 0
}

func (c *CompiledCatalog) SetOnInvalidate(fn func())          { c.onInvalidate = fn }
func (c *CompiledCatalog) SetOnInvalidateAPI(fn func(string)) { c.onInvalidateAPI = fn }

func (c *CompiledCatalog) handleEvent(ev store.DomainEvent) {
	t := ev.Type
	switch {
	case strings.HasPrefix(t, "webhook."), strings.HasPrefix(t, "access_request."), strings.HasPrefix(t, "component."), strings.HasPrefix(t, "role."):
		return
	case strings.HasPrefix(t, "account."), strings.HasPrefix(t, "author_token."):
		c.oboCache.clear()
		return
	case strings.HasPrefix(t, "consumer."), strings.HasPrefix(t, "credential."):
		c.consumerCache.clear()
		c.bindingCache.clear()
		c.openAPICache.clear()
		return
	case strings.HasPrefix(t, "binding."):
		c.bindingCache.clear()
		c.openAPICache.clear()
		if ev.APIID != "" && c.onInvalidateAPI != nil {
			c.onInvalidateAPI(ev.APIID)
		}
		return
	case strings.HasPrefix(t, "release."), strings.HasPrefix(t, "api."), strings.HasPrefix(t, "datasource."):
		c.forceGen.Add(1)
		c.snap.Store(nil)
		c.openAPICache.clear()
		if ev.APIID != "" && c.onInvalidateAPI != nil {
			c.onInvalidateAPI(ev.APIID)
		} else if c.onInvalidate != nil {
			c.onInvalidate()
		}
		return
	default:
		c.Invalidate()
	}
}

func (c *CompiledCatalog) Invalidate() {
	c.forceGen.Add(1)
	c.snap.Store(nil)
	c.consumerCache.clear()
	c.bindingCache.clear()
	c.openAPICache.clear()
	c.oboCache.clear()
	if c.onInvalidate != nil {
		c.onInvalidate()
	}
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
		var def contract.APIDefinition
		if json.Unmarshal(rel.DefinitionJSON, &def) != nil {
			continue
		}
		ir, err := contract.CompileCapabilityIR(rel.APIID, def)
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

func (c *CompiledCatalog) Routes(ctx context.Context, env string) ([]*CompiledRoute, error) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return nil, err
	}
	if env = environment.Normalize(env); env == "" {
		return s.routes, nil
	}
	out := make([]*CompiledRoute, 0, len(s.routes))
	for _, rt := range s.routes {
		if rt.Environment == env {
			out = append(out, rt)
		}
	}
	return out, nil
}

func (c *CompiledCatalog) GetDialectHint(ctx context.Context, dsID string) (string, string, bool) {
	s, err := c.snapshot(ctx)
	if err != nil {
		return "", "", false
	}
	h, ok := s.dialectByDS[dsID]
	return h.dialect, h.environment, ok
}

func (c *CompiledCatalog) AuthenticateConsumerCached(ctx context.Context, secretHash string) (*store.ConsumerRecord, error) {
	cc, err := c.AuthenticateConsumerDetailCached(ctx, secretHash)
	if err != nil {
		return nil, err
	}
	return cc.Consumer, nil
}

func (c *CompiledCatalog) AuthenticateConsumerDetailCached(ctx context.Context, secretHash string) (CachedConsumer, error) {
	now, seq, gen := time.Now().UnixNano(), c.storeSeq(), c.forceGen.Load()
	if ent, ok := c.consumerCache.get(secretHash, now, seq, gen); ok {
		if ent.CredExpiresAt != nil && !ent.CredExpiresAt.After(time.Now().UTC()) {
			c.consumerCache.mu.Lock()
			delete(c.consumerCache.items, secretHash)
			c.consumerCache.mu.Unlock()
		} else {
			return ent, nil
		}
	}
	var cons *store.ConsumerRecord
	var credExp *time.Time
	var err error
	if cs, ok := c.store.(interface {
		AuthenticateConsumerCredential(context.Context, string) (*store.ConsumerRecord, *time.Time, error)
	}); ok {
		cons, credExp, err = cs.AuthenticateConsumerCredential(ctx, secretHash)
	} else {
		cons, err = c.store.AuthenticateConsumerBySecretHash(ctx, secretHash)
	}
	if err != nil || cons == nil {
		return CachedConsumer{}, err
	}
	prefixes, _ := guardrails.ParseCIDRs(cons.AllowedCIDRs)
	cc := CachedConsumer{Consumer: cons, CredExpiresAt: credExp, AllowedPrefixes: prefixes}
	c.consumerCache.set(secretHash, cc, now, seq, gen)
	return cc, nil
}

func (c *CompiledCatalog) GetBindingCached(ctx context.Context, consumerID, apiID, env string) (*store.AccessBindingRecord, error) {
	env = environment.Default(env)
	key, now, seq, gen := bindingKey{consumerID: consumerID, apiID: apiID, env: env}, time.Now().UnixNano(), c.storeSeq(), c.forceGen.Load()
	if b, ok := c.bindingCache.get(key, now, seq, gen); ok {
		if b != nil && (b.RevokedAt != nil || (b.ExpiresAt != nil && b.ExpiresAt.Before(time.Now().UTC()))) {
			c.bindingCache.mu.Lock()
			delete(c.bindingCache.items, key)
			c.bindingCache.mu.Unlock()
		} else {
			return b, nil
		}
	}
	b, err := c.store.GetBinding(ctx, consumerID, apiID, env)
	if err != nil || b == nil || b.RevokedAt != nil {
		return nil, err
	}
	c.bindingCache.set(key, b, now, seq, gen)
	return b, nil
}

func (c *CompiledCatalog) GetOrBuildOpenAPI(ctx context.Context, env, consumerID string, builder func([]*CompiledRoute) ([]byte, error)) ([]byte, error) {
	if env = environment.Normalize(env); !environment.Valid(env) {
		env = environment.Prod
	}
	s, err := c.snapshot(ctx)
	if err != nil {
		return nil, err
	}
	key, now, seq, gen := apiEnvKey{env: env, apiID: consumerID}, time.Now().UnixNano(), c.storeSeq(), c.forceGen.Load()
	if payload, ok := c.openAPICache.get(key, now, seq, gen); ok {
		return payload, nil
	}
	routes := s.routes
	if env != "" {
		routes = make([]*CompiledRoute, 0, len(s.routes))
		for _, rt := range s.routes {
			if rt.Environment == env {
				routes = append(routes, rt)
			}
		}
	}
	payload, err := builder(routes)
	if err != nil {
		return nil, err
	}
	c.openAPICache.set(key, payload, now, seq, gen)
	return payload, nil
}

func (c *CompiledCatalog) GetOBOAuthorCached(tokenHash string) (*guardrails.OBOIdentity, bool) {
	return c.oboCache.get(tokenHash, time.Now().UnixNano(), c.storeSeq(), c.forceGen.Load())
}

func (c *CompiledCatalog) SetOBOAuthorCached(tokenHash string, ident *guardrails.OBOIdentity) {
	if ident == nil {
		return
	}
	cp := *ident
	c.oboCache.set(tokenHash, &cp, time.Now().UnixNano(), c.storeSeq(), c.forceGen.Load())
}
