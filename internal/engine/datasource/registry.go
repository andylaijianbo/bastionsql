package datasource

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	chdriver "github.com/ClickHouse/clickhouse-go/v2"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/guardrails"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	trinodriver "github.com/trinodb/trino-go-client/trino"
	_ "modernc.org/sqlite"
)

const dsCacheTTL = 15 * time.Second

var dialerSeq atomic.Uint64

// trinoClientSeq keeps Trino custom-client keys unique per pool. The driver
// registry is process-global, so two registries (or a replaced pool) must not
// overwrite each other's HTTP client.
var trinoClientSeq atomic.Uint64

var networkSQLDrivers = []string{"postgresql", "mysql", "starrocks", "clickhouse", "trino", "sqlserver", "oracle"}

func isNetworkSQLDriver(driver string) bool {
	return slices.Contains(networkSQLDrivers, driver)
}

// driverKind maps a persisted datasource dialect to the execution driver.
// StarRocks and Doris speak the MySQL wire protocol but do not share MySQL's
// transaction semantics, so they keep their own driver kind while the SQL
// parser still normalizes them to mysql.
func driverKind(dialect string) string {
	switch strings.ToLower(strings.TrimSpace(dialect)) {
	case "starrocks", "doris":
		return "starrocks"
	case "http", "http-upstream", "http_upstream":
		return "http"
	default:
		return sqlast.NormalizeDialect(dialect)
	}
}

type dsCacheEntry struct {
	dialect, driver, status string
	fp                      string
	conn                    *store.DatasourceConnection
	seq                     uint64
	expNano                 int64
}

type dsLoadCall struct {
	done chan struct{}
	ent  dsCacheEntry
	err  error
}

type sqlDBEntry struct {
	fp        string
	db        *sql.DB
	pool      *pgxpool.Pool
	httpTrans *http.Transport
	// trinoClient is the key this pool's HTTP client is registered under in
	// the Trino driver, removed again on close.
	trinoClient string
}

func (e *sqlDBEntry) close() {
	if e.db != nil {
		_ = e.db.Close()
	}
	if e.trinoClient != "" {
		trinodriver.DeregisterCustomClient(e.trinoClient)
	}
	if e.pool != nil {
		e.pool.Close()
	}
	if e.httpTrans != nil {
		e.httpTrans.CloseIdleConnections()
	}
}

type poolLoadCall struct {
	done chan struct{}
	db   *sql.DB
	err  error
}

type Registry struct {
	store          store.Store
	netGuard       *NetGuard
	cb             *guardrails.CircuitBreaker
	httpTrans      *http.Transport
	dsMu           sync.RWMutex
	dsCache        map[string]dsCacheEntry
	dsSfMu         sync.Mutex
	dsInflight     map[string]*dsLoadCall
	protectedPaths map[string]bool
	mu             sync.Mutex
	sqlDBs         map[string]*sqlDBEntry
	sqlDBInflight  map[string]*poolLoadCall
	sqliteDBs      map[string]*sqliteEntry
	dialNetKey     string
	dialOnce       sync.Once
	// closed is set by Close under mu; pools built afterwards are closed
	// instead of being stored.
	closed bool
}

func errRegistryClosed() error {
	return berr.New(berr.CodeDatasourceUnavailable, "Datasource registry is shut down", map[string]any{"retry": true})
}

func NewRegistry(metadataStore store.Store, netGuard *NetGuard) *Registry {
	if netGuard == nil {
		netGuard = NewNetGuard(nil, false)
	}
	return &Registry{
		store: metadataStore, netGuard: netGuard, cb: guardrails.NewCircuitBreaker(5, 15*time.Second),
		httpTrans:      &http.Transport{DialContext: netGuard.DialContext, MaxIdleConnsPerHost: 16, IdleConnTimeout: 60 * time.Second},
		dsCache:        make(map[string]dsCacheEntry),
		dsInflight:     make(map[string]*dsLoadCall),
		protectedPaths: make(map[string]bool),
		sqlDBs:         make(map[string]*sqlDBEntry), sqlDBInflight: make(map[string]*poolLoadCall), sqliteDBs: make(map[string]*sqliteEntry),
	}
}

// ValidateHost applies the outbound policy without exposing mutable network settings.
func (r *Registry) ValidateHost(host string) error { return r.netGuard.ValidateHost(host) }

func retirePoolAsync(e *sqlDBEntry) {
	if e != nil {
		time.AfterFunc(30*time.Second, e.close)
	}
}

func (r *Registry) Evict(dsID string) {
	if r.cb != nil {
		r.cb.Reset(dsID)
	}
	r.dsMu.Lock()
	delete(r.dsCache, dsID)
	r.dsMu.Unlock()
	r.mu.Lock()
	for _, driver := range networkSQLDrivers {
		if e, ok := r.sqlDBs[driver+":"+dsID]; ok {
			delete(r.sqlDBs, driver+":"+dsID)
			retirePoolAsync(e)
		}
	}
	oldSQ := r.sqliteDBs[dsID]
	delete(r.sqliteDBs, dsID)
	r.mu.Unlock()
	retireSQLitePoolAsync(oldSQ)
}

func (r *Registry) Close() error {
	r.dsMu.Lock()
	clear(r.dsCache)
	r.dsMu.Unlock()
	r.mu.Lock()
	r.closed = true
	dbs, sqs := r.sqlDBs, r.sqliteDBs
	r.sqlDBs, r.sqliteDBs = make(map[string]*sqlDBEntry), make(map[string]*sqliteEntry)
	r.mu.Unlock()
	for _, e := range dbs {
		e.close()
	}
	for _, e := range sqs {
		e.closeAll()
	}
	if r.httpTrans != nil {
		r.httpTrans.CloseIdleConnections()
	}
	return nil
}

func (r *Registry) storeSeq() uint64 { return r.store.DatasourceMutationSeq() }
func (r *Registry) GetMetadata(ctx context.Context, dsID string) (*store.DatasourceRecord, error) {
	rec, _, err := r.store.GetDatasource(ctx, dsID)
	return rec, err
}

func (r *Registry) loadDatasourceEntry(ctx context.Context, dsID string) (dsCacheEntry, error) {
	seq, now := r.storeSeq(), time.Now().UnixNano()
	r.dsMu.RLock()
	ent, ok := r.dsCache[dsID]
	r.dsMu.RUnlock()
	if ok && ent.seq == seq && now < ent.expNano {
		return ent, nil
	}

	r.dsSfMu.Lock()
	if call, exists := r.dsInflight[dsID]; exists {
		r.dsSfMu.Unlock()
		select {
		case <-call.done:
			if call.err != nil {
				return dsCacheEntry{}, call.err
			}
			return call.ent, nil
		case <-ctx.Done():
			return dsCacheEntry{}, ctx.Err()
		}
	}
	call := &dsLoadCall{done: make(chan struct{})}
	r.dsInflight[dsID] = call
	r.dsSfMu.Unlock()

	go func() {
		var ent dsCacheEntry
		var callErr error
		defer func() {
			if rec := recover(); rec != nil {
				callErr = berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q", dsID), fmt.Errorf("panic: %v", rec), map[string]any{"retry": true})
			}
			call.ent, call.err = ent, callErr
			r.dsSfMu.Lock()
			delete(r.dsInflight, dsID)
			r.dsSfMu.Unlock()
			close(call.done)
		}()

		loadCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		rec, connCfg, err := r.store.GetDatasource(loadCtx, dsID)
		if err != nil {
			callErr = berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q", dsID), err, map[string]any{"retry": true})
			return
		}
		if rec == nil || connCfg == nil {
			callErr = berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is not registered", dsID))
			return
		}
		ent = dsCacheEntry{
			dialect: sqlast.NormalizeDialect(rec.Dialect),
			driver:  driverKind(rec.Dialect),
			status:  rec.Status,
			fp:      connFingerprint(*connCfg),
			conn:    connCfg,
			seq:     r.storeSeq(),
			expNano: time.Now().UnixNano() + int64(dsCacheTTL),
		}
		r.dsMu.Lock()
		r.dsCache[dsID] = ent
		r.dsMu.Unlock()
	}()

	select {
	case <-call.done:
		if call.err != nil {
			return dsCacheEntry{}, call.err
		}
		return call.ent, nil
	case <-ctx.Done():
		return dsCacheEntry{}, ctx.Err()
	}
}

func (r *Registry) prepareSQL(ctx context.Context, dsID, driverSQL string, checkStatus bool) (dsCacheEntry, string, error) {
	ent, err := r.loadDatasourceEntry(ctx, dsID)
	if err != nil {
		return dsCacheEntry{}, "", err
	}
	if checkStatus && ent.status == "unavailable" {
		return dsCacheEntry{}, "", berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is currently unavailable", dsID), map[string]any{"retry": true})
	}
	cleanSQL, err := sqlast.StripTrailingSemicolon(driverSQL, ent.dialect)
	if err != nil {
		return dsCacheEntry{}, "", berr.New(berr.CodeSQLRejected, err.Error())
	}
	return ent, cleanSQL, nil
}

// withCircuit runs one datasource call under the circuit breaker. Only
// datasource-side failures (unavailable, timeout) count against the target. A
// call its caller canceled, a panic and any other error release the half-open
// probe without a verdict, so one consumer aborting slow queries cannot open
// the circuit shared by every consumer of the datasource. The permit token
// keeps a call admitted before the circuit opened from releasing or closing a
// later probe.
func (r *Registry) withCircuit(dsID string, run func() (QueryResult, error)) (QueryResult, error) {
	token, err := r.cb.AllowToken(dsID)
	if err != nil {
		return QueryResult{}, err
	}
	completed := false
	defer func() {
		if !completed {
			r.cb.ReleaseProbeToken(dsID, token)
		}
	}()
	result, err := run()
	switch {
	case err == nil:
		r.cb.RecordSuccessToken(dsID, token)
	case errors.Is(err, context.Canceled):
		r.cb.ReleaseProbeToken(dsID, token)
	case isCircuitFailure(err):
		r.cb.RecordFailureToken(dsID, token)
	default:
		r.cb.ReleaseProbeToken(dsID, token)
	}
	completed = true
	return result, err
}

func isCircuitFailure(err error) bool {
	be, ok := berr.AsBastionError(err)
	return ok && (be.Code == berr.CodeDatasourceUnavailable || be.Code == berr.CodeTimeout)
}

func (r *Registry) getNetworkSQLDB(ctx context.Context, dialect, dsID string, conn store.DatasourceConnection) (*sql.DB, error) {
	return r.getNetworkSQLDBWithFP(ctx, dialect, dsID, conn, connFingerprint(conn))
}

func (r *Registry) getNetworkSQLDBWithFP(ctx context.Context, driver, dsID string, conn store.DatasourceConnection, fp string) (*sql.DB, error) {
	if !isNetworkSQLDriver(driver) {
		return nil, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Unsupported dialect %q", driver))
	}
	key := driver + ":" + dsID
	sfKey := key + ":" + fp
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, errRegistryClosed()
	}
	if cur, ok := r.sqlDBs[key]; ok && cur.fp == fp {
		r.mu.Unlock()
		return cur.db, nil
	}
	if call, ok := r.sqlDBInflight[sfKey]; ok {
		r.mu.Unlock()
		select {
		case <-call.done:
			return call.db, call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &poolLoadCall{done: make(chan struct{})}
	r.sqlDBInflight[sfKey] = call
	r.mu.Unlock()

	var entry *sqlDBEntry
	var initErr error
	defer func() {
		if rec := recover(); rec != nil {
			initErr = berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to initialize pool for %q", dsID), fmt.Errorf("panic: %v", rec), map[string]any{"retry": true})
		}
		if initErr == nil && entry != nil {
			call.db = entry.db
		} else {
			call.err = initErr
		}
		r.mu.Lock()
		delete(r.sqlDBInflight, sfKey)
		r.mu.Unlock()
		close(call.done)
	}()

	initCtx, initCancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer initCancel()

	switch driver {
	case "postgresql":
		connStr, host, err := buildPGConnString(conn)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		if err := r.ValidateHost(host); err != nil {
			initErr = err
			return nil, initErr
		}
		cfg, err := pgxpool.ParseConfig(connStr)
		if err != nil {
			slog.Warn("invalid PostgreSQL datasource configuration", "datasource", dsID, "error", err)
			initErr = berr.Internal(berr.CodeValidationFailed,
				"Invalid PostgreSQL configuration: expected a postgres:// or postgresql:// URL such as postgres://user:password@host:5432/database?sslmode=require with a single host and valid query parameters (sslmode=disable|allow|prefer|require|verify-ca|verify-full, connect_timeout in seconds)", err)
			return nil, initErr
		}
		cfg.MaxConns, cfg.MaxConnIdleTime, cfg.ConnConfig.ConnectTimeout, cfg.ConnConfig.DialFunc = 10, 2*time.Minute, 5*time.Second, r.netGuard.DialContext
		if conn.SSL != nil && conn.SSL.Enabled {
			if cfg.ConnConfig.TLSConfig, _, err = BuildTLSConfig(host, conn.SSL, r.netGuard.DevInsecure); err != nil {
				initErr = err
				return nil, initErr
			}
		}
		pool, err := pgxpool.NewWithConfig(initCtx, cfg)
		if err != nil {
			initErr = berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot initialize PostgreSQL pool for %q", dsID), err, map[string]any{"retry": true})
			return nil, initErr
		}
		db := stdlib.OpenDBFromPool(pool)
		db.SetConnMaxIdleTime(2 * time.Minute)
		entry = &sqlDBEntry{fp: fp, db: db, pool: pool}
	case "mysql", "starrocks":
		defaultPort := 0
		if driver == "starrocks" {
			defaultPort = 9030
		}
		dsn, host, err := buildMySQLDSN(conn, r.ensureMySQLDialer(), defaultPort)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		if err := r.ValidateHost(host); err != nil {
			initErr = err
			return nil, initErr
		}
		if conn.SSL != nil && conn.SSL.Enabled {
			tlsCfg, tlsKey, tErr := BuildTLSConfig(host, conn.SSL, r.netGuard.DevInsecure)
			if tErr != nil {
				initErr = tErr
				return nil, initErr
			}
			if tlsCfg != nil {
				if err := mysql.RegisterTLSConfig(tlsKey, tlsCfg); err != nil {
					slog.Warn("register MySQL TLS configuration", "datasource", dsID, "error", err)
					initErr = berr.Internal(berr.CodeValidationFailed, "Register MySQL TLS configuration", err)
					return nil, initErr
				}
				if mCfg, _ := mysql.ParseDSN(dsn); mCfg != nil {
					mCfg.TLSConfig = tlsKey
					dsn = mCfg.FormatDSN()
				}
			}
		}
		db, err := sql.Open("mysql", dsn)
		if err != nil {
			initErr = berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot open MySQL pool for %q", dsID), err, map[string]any{"retry": true})
			return nil, initErr
		}
		db.SetMaxOpenConns(10)
		db.SetConnMaxIdleTime(2 * time.Minute)
		entry = &sqlDBEntry{fp: fp, db: db}
	case "clickhouse":
		opts, host, err := buildClickHouseOptions(conn, r.netGuard.DevInsecure)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		if err := r.ValidateHost(host); err != nil {
			initErr = err
			return nil, initErr
		}
		opts.DialContext = func(ctx context.Context, addr string) (net.Conn, error) {
			return r.netGuard.DialContext(ctx, "tcp", addr)
		}
		opts.DialTimeout = 5 * time.Second
		opts.ReadTimeout = 30 * time.Second
		opts.MaxOpenConns = 10
		db := chdriver.OpenDB(opts)
		db.SetConnMaxIdleTime(2 * time.Minute)
		entry = &sqlDBEntry{fp: fp, db: db}
	case "sqlserver":
		dsn, host, err := buildSQLServerDSN(conn)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		if err := r.ValidateHost(host); err != nil {
			initErr = err
			return nil, initErr
		}
		db, err := openSQLServerDB(dsn, r.netGuard)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		db.SetConnMaxIdleTime(2 * time.Minute)
		entry = &sqlDBEntry{fp: fp, db: db}
	case "oracle":
		dsn, host, err := buildOracleDSN(conn)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		if err := r.ValidateHost(host); err != nil {
			initErr = err
			return nil, initErr
		}
		db, err := openOracleDB(conn, dsn, host, r.netGuard, r.netGuard.DevInsecure)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		db.SetConnMaxIdleTime(2 * time.Minute)
		entry = &sqlDBEntry{fp: fp, db: db}
	case "trino":
		dsn, host, tlsCfg, err := buildTrinoDSN(conn, r.netGuard.DevInsecure)
		if err != nil {
			initErr = err
			return nil, initErr
		}
		if err := r.ValidateHost(host); err != nil {
			initErr = err
			return nil, initErr
		}
		clientKey := fmt.Sprintf("bastion_trino_%s_%d", dsID, trinoClientSeq.Add(1))
		transport := &http.Transport{
			DialContext:           r.netGuard.DialContext,
			MaxIdleConnsPerHost:   16,
			IdleConnTimeout:       60 * time.Second,
			TLSClientConfig:       tlsCfg,
			Proxy:                 nil,
			ForceAttemptHTTP2:     true,
			ResponseHeaderTimeout: 30 * time.Second,
		}
		client := &http.Client{
			Transport: transport,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 5 {
					return fmt.Errorf("too many redirects")
				}
				if !strings.EqualFold(req.URL.Hostname(), host) {
					return fmt.Errorf("cross-host redirect rejected")
				}
				return nil
			},
		}
		if err := trinodriver.RegisterCustomClient(clientKey, client); err != nil {
			transport.CloseIdleConnections()
			initErr = berr.Internal(berr.CodeDatasourceUnavailable, "Register Trino HTTP client", err)
			return nil, initErr
		}
		dsn = withQueryParam(dsn, "custom_client", clientKey)
		db, err := sql.Open("trino", dsn)
		if err != nil {
			trinodriver.DeregisterCustomClient(clientKey)
			transport.CloseIdleConnections()
			initErr = berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot open Trino pool for %q", dsID), err, map[string]any{"retry": true})
			return nil, initErr
		}
		db.SetMaxOpenConns(10)
		db.SetConnMaxIdleTime(2 * time.Minute)
		entry = &sqlDBEntry{fp: fp, db: db, httpTrans: transport, trinoClient: clientKey}
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		entry.close()
		entry, initErr = nil, errRegistryClosed()
		return nil, initErr
	}
	if cur, ok := r.sqlDBs[key]; ok && cur.fp == fp {
		r.mu.Unlock()
		entry.close()
		entry = cur
		return cur.db, nil
	} else if ok {
		retirePoolAsync(cur)
	}
	r.sqlDBs[key] = entry
	r.mu.Unlock()
	return entry.db, nil
}

func (r *Registry) ensureMySQLDialer() string {
	r.dialOnce.Do(func() {
		key := fmt.Sprintf("bastion_tcp_%d", dialerSeq.Add(1))
		mysql.RegisterDialContext(key, func(ctx context.Context, addr string) (net.Conn, error) {
			return r.netGuard.DialContext(ctx, "tcp", addr)
		})
		r.dialNetKey = key
	})
	return r.dialNetKey
}

func connFingerprint(conn store.DatasourceConnection) string {
	b, _ := json.Marshal(conn)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
