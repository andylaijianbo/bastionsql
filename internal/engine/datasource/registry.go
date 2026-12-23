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
	"net/url"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	chdriver "github.com/ClickHouse/clickhouse-go/v2"
	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/guardrails"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	trinodriver "github.com/trinodb/trino-go-client/trino"
	_ "modernc.org/sqlite"
)

const dsCacheTTL = 15 * time.Second

var dialerSeq atomic.Uint64

type QueryResult struct {
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"rowCount"`
	Truncated bool             `json:"truncated"`
	DriverSQL string           `json:"driverSql,omitempty"`
}

// driverKind maps a persisted datasource dialect to the execution driver.
// StarRocks and Doris speak the MySQL wire protocol but do not share MySQL's
// transaction semantics, so they keep their own driver kind while the SQL
// parser still normalizes them to mysql.
func driverKind(dialect string) string {
	switch strings.ToLower(strings.TrimSpace(dialect)) {
	case "", "postgresql", "postgres", "pg":
		return "postgresql"
	case "mysql", "mariadb", "tidb":
		return "mysql"
	case "starrocks", "doris":
		return "starrocks"
	case "sqlite", "sqlite3":
		return "sqlite"
	case "clickhouse", "ch":
		return "clickhouse"
	case "trino", "presto":
		return "trino"
	case "sqlserver", "mssql":
		return "sqlserver"
	case "oracle", "ora":
		return "oracle"
	case "http", "http-upstream", "http_upstream":
		return "http"
	default:
		return strings.ToLower(strings.TrimSpace(dialect))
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
	fp   string
	db   *sql.DB
	pool *pgxpool.Pool
}

func (e *sqlDBEntry) close() {
	if e.db != nil {
		_ = e.db.Close()
	}
	if e.pool != nil {
		e.pool.Close()
	}
}

type sqliteEntry struct {
	db      *sql.DB
	roDB    *sql.DB
	owned   bool
	mu      sync.Mutex
	roConn  *sql.Conn
	roStmts map[string]*sql.Stmt
}

func (e *sqliteEntry) closeAll() {
	e.releaseROConn()
	if e.owned {
		if e.roDB != nil {
			_ = e.roDB.Close()
		}
		if e.db != nil {
			_ = e.db.Close()
		}
	}
}

func (e *sqliteEntry) releaseROConnLocked() {
	for k, st := range e.roStmts {
		_ = st.Close()
		delete(e.roStmts, k)
	}
	if e.roConn != nil {
		_, _ = e.roConn.ExecContext(context.Background(), `PRAGMA query_only = OFF;`)
		_ = e.roConn.Close()
		e.roConn = nil
	}
}
func (e *sqliteEntry) releaseROConn() { e.mu.Lock(); e.releaseROConnLocked(); e.mu.Unlock() }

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
	sqliteDBs      map[string]*sqliteEntry
	dialNetKey     string
	dialOnce       sync.Once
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
		sqlDBs:         make(map[string]*sqlDBEntry), sqliteDBs: make(map[string]*sqliteEntry),
	}
}

func extractSQLiteFilePath(dsn string) (string, bool) {
	s := strings.TrimSpace(dsn)
	if s == "" || s == ":memory:" || strings.Contains(s, "mode=memory") {
		return "", false
	}
	if strings.HasPrefix(strings.ToLower(s), "file:") {
		if u, err := url.Parse(s); err == nil && u.Path != "" {
			s = u.Path
			if runtime.GOOS == "windows" && len(s) >= 3 && s[0] == '/' && s[2] == ':' {
				s = s[1:]
			}
		} else {
			s = s[5:]
			if idx := strings.IndexByte(s, '?'); idx >= 0 {
				s = s[:idx]
			}
		}
	}
	abs, err := filepath.Abs(s)
	if err != nil {
		abs = filepath.Clean(s)
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		abs = resolved
	}
	if runtime.GOOS == "windows" {
		abs = strings.ToLower(abs)
	}
	return abs, true
}

func (r *Registry) SetProtectedPath(dsn string) {
	p, ok := extractSQLiteFilePath(dsn)
	if !ok {
		return
	}
	r.mu.Lock()
	r.protectedPaths[p] = true
	r.mu.Unlock()
}

func (r *Registry) isProtectedSQLitePath(dsn string) bool {
	p, ok := extractSQLiteFilePath(dsn)
	if !ok {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.protectedPaths[p]
}

// ValidateHost applies the outbound policy without exposing mutable network settings.
func (r *Registry) ValidateHost(host string) error { return r.netGuard.ValidateHost(host) }

func (r *Registry) RegisterSQLiteDB(dsID string, db *sql.DB) {
	r.mu.Lock()
	old := r.sqliteDBs[dsID]
	r.sqliteDBs[dsID] = &sqliteEntry{db: db}
	r.mu.Unlock()
	if old != nil {
		old.closeAll()
	}
}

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
	for _, prefix := range []string{"postgresql:", "mysql:", "starrocks:", "clickhouse:", "trino:", "sqlserver:", "oracle:"} {
		if e, ok := r.sqlDBs[prefix+dsID]; ok {
			delete(r.sqlDBs, prefix+dsID)
			retirePoolAsync(e)
		}
	}
	oldSQ := r.sqliteDBs[dsID]
	delete(r.sqliteDBs, dsID)
	r.mu.Unlock()
	if oldSQ != nil {
		oldSQ.closeAll()
	}
}

func (r *Registry) Close() error {
	r.dsMu.Lock()
	clear(r.dsCache)
	r.dsMu.Unlock()
	r.mu.Lock()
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

func (r *Registry) storeSeq() uint64 { return r.store.MutationSeq() }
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

	defer func() {
		r.dsSfMu.Lock()
		delete(r.dsInflight, dsID)
		r.dsSfMu.Unlock()
		close(call.done)
	}()

	rec, connCfg, err := r.store.GetDatasource(ctx, dsID)
	if err != nil {
		call.err = berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q", dsID), err, map[string]any{"retry": true})
		return dsCacheEntry{}, call.err
	}
	if rec == nil || connCfg == nil {
		call.err = berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is not registered", dsID))
		return dsCacheEntry{}, call.err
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
	call.ent = ent
	r.dsMu.Lock()
	r.dsCache[dsID] = ent
	r.dsMu.Unlock()
	return ent, nil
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

func (r *Registry) withCircuit(dsID string, run func() (QueryResult, error)) (QueryResult, error) {
	if err := r.cb.Allow(dsID); err != nil {
		return QueryResult{}, err
	}
	// A panic must release a half-open probe without recording success.
	completed := false
	defer func() {
		if !completed {
			r.cb.ReleaseProbe(dsID)
		}
	}()
	result, err := run()
	if err == nil {
		r.cb.RecordSuccess(dsID)
	} else if be, ok := berr.AsBastionError(err); ok && (be.Code == berr.CodeDatasourceUnavailable || be.Code == berr.CodeTimeout) {
		r.cb.RecordFailure(dsID)
	} else {
		r.cb.ReleaseProbe(dsID)
	}
	completed = true
	return result, err
}

func (r *Registry) ExecuteReadOnly(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	return r.withCircuit(dsID, func() (QueryResult, error) {
		return r.executeReadOnlyInner(ctx, dsID, driverSQL, driverArgs, contract.EffectiveTimeoutMs(timeoutMs), contract.EffectiveMaxRows(maxRows))
	})
}

func (r *Registry) executeReadOnlyInner(ctx context.Context, dsID, driverSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	ent, cleanSQL, err := r.prepareSQL(ctx, dsID, driverSQL, true)
	if err != nil {
		return QueryResult{}, err
	}
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	switch ent.driver {
	case "sqlite":
		return r.execSQLiteReadOnly(qCtx, dsID, *ent.conn, cleanSQL, driverArgs, maxRows)
	case "clickhouse":
		return r.execClickHouseReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "trino":
		return r.execTrinoReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "sqlserver":
		return r.execSQLServerReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "oracle":
		return r.execOracleReadOnly(qCtx, dsID, *ent.conn, ent.fp, cleanSQL, driverArgs, timeoutMs, maxRows)
	}
	db, err := r.getNetworkSQLDBWithFP(qCtx, ent.driver, dsID, *ent.conn, ent.fp)
	if err != nil {
		return QueryResult{}, err
	}
	if ent.driver == "starrocks" {
		// StarRocks and Doris do not expose MySQL's read-only transaction
		// semantics. The AST firewall still restricts the statement to SELECT
		// and the datasource account should be read-only.
		boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT %d", cleanSQL, maxRows+1)
		rows, err := db.QueryContext(qCtx, boundedSQL, driverArgs...)
		if err != nil {
			return QueryResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Database query execution failed")
		}
		defer func() { _ = rows.Close() }()
		return collectSQLRows(rows, maxRows, boundedSQL)
	}
	tx, err := db.BeginTx(qCtx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to open read-only transaction on datasource %q", dsID), err, map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()
	var boundedSQL string
	if ent.driver == "postgresql" {
		if _, err := tx.ExecContext(qCtx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
			return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Set statement_timeout on read-only transaction", err)
		}
		boundedSQL = fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT $%d", cleanSQL, len(driverArgs)+1)
	} else {
		_, _ = tx.ExecContext(qCtx, fmt.Sprintf(`SET SESSION max_execution_time = %d`, timeoutMs))
		boundedSQL = fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT ?", cleanSQL)
	}
	args := appendArg(driverArgs, maxRows+1)
	rows, err := tx.QueryContext(qCtx, boundedSQL, args...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(qCtx, err, timeoutMs, "Database query execution failed")
	}
	defer func() { _ = rows.Close() }()
	res, err := collectSQLRows(rows, maxRows, boundedSQL)
	if err != nil {
		return QueryResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, fmt.Sprintf("Commit read-only transaction on datasource %q", dsID), err)
	}
	return res, nil
}

func (r *Registry) execClickHouseReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "clickhouse", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	// ClickHouse has no MySQL-style transaction here, and the SQL is already
	// restricted to SELECT by the AST firewall.
	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT %d", cleanSQL, maxRows+1)
	rows, err := db.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "ClickHouse query execution failed")
	}
	defer func() { _ = rows.Close() }()
	return collectSQLRows(rows, maxRows, boundedSQL)
}

func (r *Registry) execTrinoReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "trino", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to open read-only transaction on datasource %q", dsID), err, map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback() }()
	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT %d", cleanSQL, maxRows+1)
	rows, err := tx.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "Trino query execution failed")
	}
	res, err := collectSQLRows(rows, maxRows, boundedSQL)
	_ = rows.Close()
	if err != nil {
		return QueryResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, fmt.Sprintf("Commit read-only transaction on datasource %q", dsID), err)
	}
	return res, nil
}

func (r *Registry) execSQLServerReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "sqlserver", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	boundedSQL := fmt.Sprintf("SELECT TOP (%d) * FROM (\n%s\n) AS bastion_bounded", maxRows+1, cleanSQL)
	rows, err := db.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "SQL Server query execution failed")
	}
	defer func() { _ = rows.Close() }()
	return collectSQLRows(rows, maxRows, boundedSQL)
}

func (r *Registry) execOracleReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, fp, cleanSQL string, driverArgs []any, timeoutMs, maxRows int) (QueryResult, error) {
	db, err := r.getNetworkSQLDBWithFP(ctx, "oracle", dsID, conn, fp)
	if err != nil {
		return QueryResult{}, err
	}
	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) bastion_bounded WHERE ROWNUM <= %d", cleanSQL, maxRows+1)
	rows, err := db.QueryContext(ctx, boundedSQL, driverArgs...)
	if err != nil {
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "Oracle query execution failed")
	}
	defer func() { _ = rows.Close() }()
	return collectSQLRows(rows, maxRows, boundedSQL)
}

func appendArg(driverArgs []any, tail any) []any {
	args := make([]any, len(driverArgs)+1)
	copy(args, driverArgs)
	args[len(driverArgs)] = tail
	return args
}

func (r *Registry) getNetworkSQLDB(ctx context.Context, dialect, dsID string, conn store.DatasourceConnection) (*sql.DB, error) {
	return r.getNetworkSQLDBWithFP(ctx, dialect, dsID, conn, connFingerprint(conn))
}

func (r *Registry) getNetworkSQLDBWithFP(ctx context.Context, driver, dsID string, conn store.DatasourceConnection, fp string) (*sql.DB, error) {
	switch driver {
	case "postgresql", "mysql", "starrocks", "clickhouse", "trino", "sqlserver", "oracle":
	default:
		return nil, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Unsupported dialect %q", driver))
	}
	key := driver + ":" + dsID
	r.mu.Lock()
	if cur, ok := r.sqlDBs[key]; ok && cur.fp == fp {
		r.mu.Unlock()
		return cur.db, nil
	}
	r.mu.Unlock()

	var entry *sqlDBEntry
	switch driver {
	case "postgresql":
		connStr, host, err := buildPGConnString(conn)
		if err != nil {
			return nil, err
		}
		if err := r.ValidateHost(host); err != nil {
			return nil, err
		}
		cfg, err := pgxpool.ParseConfig(connStr)
		if err != nil {
			slog.Warn("invalid PostgreSQL datasource configuration", "datasource", dsID, "error", err)
			return nil, berr.Internal(berr.CodeValidationFailed,
				"Invalid PostgreSQL configuration: expected a postgres:// or postgresql:// URL such as postgres://user:password@host:5432/database?sslmode=require with a single host and valid query parameters (sslmode=disable|allow|prefer|require|verify-ca|verify-full, connect_timeout in seconds)", err)
		}
		cfg.MaxConns, cfg.ConnConfig.ConnectTimeout, cfg.ConnConfig.DialFunc = 10, 5*time.Second, r.netGuard.DialContext
		if conn.SSL != nil && conn.SSL.Enabled {
			if cfg.ConnConfig.TLSConfig, _, err = BuildTLSConfig(host, conn.SSL, r.netGuard.DevInsecure); err != nil {
				return nil, err
			}
		}
		pool, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			return nil, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot initialize PostgreSQL pool for %q", dsID), err, map[string]any{"retry": true})
		}
		entry = &sqlDBEntry{fp: fp, db: stdlib.OpenDBFromPool(pool), pool: pool}
	case "mysql", "starrocks":
		defaultPort := 0
		if driver == "starrocks" {
			defaultPort = 9030
		}
		dsn, host, err := buildMySQLDSN(conn, r.ensureMySQLDialer(), defaultPort)
		if err != nil {
			return nil, err
		}
		if err := r.ValidateHost(host); err != nil {
			return nil, err
		}
		if conn.SSL != nil && conn.SSL.Enabled {
			tlsCfg, tlsKey, tErr := BuildTLSConfig(host, conn.SSL, r.netGuard.DevInsecure)
			if tErr != nil {
				return nil, tErr
			}
			if tlsCfg != nil {
				if err := mysql.RegisterTLSConfig(tlsKey, tlsCfg); err != nil {
					slog.Warn("register MySQL TLS configuration", "datasource", dsID, "error", err)
					return nil, berr.Internal(berr.CodeValidationFailed, "Register MySQL TLS configuration", err)
				}
				if mCfg, _ := mysql.ParseDSN(dsn); mCfg != nil {
					mCfg.TLSConfig = tlsKey
					dsn = mCfg.FormatDSN()
				}
			}
		}
		db, err := sql.Open("mysql", dsn)
		if err != nil {
			return nil, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot open MySQL pool for %q", dsID), err, map[string]any{"retry": true})
		}
		db.SetMaxOpenConns(10)
		db.SetConnMaxIdleTime(30 * time.Second)
		entry = &sqlDBEntry{fp: fp, db: db}
	case "clickhouse":
		opts, host, err := buildClickHouseOptions(conn, r.netGuard.DevInsecure)
		if err != nil {
			return nil, err
		}
		if err := r.ValidateHost(host); err != nil {
			return nil, err
		}
		opts.DialContext = func(ctx context.Context, addr string) (net.Conn, error) {
			return r.netGuard.DialContext(ctx, "tcp", addr)
		}
		opts.DialTimeout = 5 * time.Second
		opts.ReadTimeout = 30 * time.Second
		opts.MaxOpenConns = 10
		entry = &sqlDBEntry{fp: fp, db: chdriver.OpenDB(opts)}
	case "sqlserver":
		dsn, host, err := buildSQLServerDSN(conn)
		if err != nil {
			return nil, err
		}
		if err := r.ValidateHost(host); err != nil {
			return nil, err
		}
		db, err := openSQLServerDB(dsn, r.netGuard)
		if err != nil {
			return nil, err
		}
		entry = &sqlDBEntry{fp: fp, db: db}
	case "oracle":
		dsn, host, err := buildOracleDSN(conn)
		if err != nil {
			return nil, err
		}
		if err := r.ValidateHost(host); err != nil {
			return nil, err
		}
		db, err := openOracleDB(conn, dsn, host, r.netGuard, r.netGuard.DevInsecure)
		if err != nil {
			return nil, err
		}
		entry = &sqlDBEntry{fp: fp, db: db}
	case "trino":
		dsn, host, tlsCfg, err := buildTrinoDSN(conn, r.netGuard.DevInsecure)
		if err != nil {
			return nil, err
		}
		if err := r.ValidateHost(host); err != nil {
			return nil, err
		}
		clientKey := "bastion_trino_" + dsID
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
			return nil, berr.Internal(berr.CodeDatasourceUnavailable, "Register Trino HTTP client", err)
		}
		dsn = withQueryParam(dsn, "custom_client", clientKey)
		db, err := sql.Open("trino", dsn)
		if err != nil {
			return nil, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot open Trino pool for %q", dsID), err, map[string]any{"retry": true})
		}
		db.SetMaxOpenConns(10)
		entry = &sqlDBEntry{fp: fp, db: db}
	}
	r.mu.Lock()
	if cur, ok := r.sqlDBs[key]; ok && cur.fp == fp {
		r.mu.Unlock()
		entry.close()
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

func buildSQLiteReadOnlyDSN(dsn string) string {
	s := strings.TrimSpace(dsn)
	if strings.HasPrefix(strings.ToLower(s), "file:") {
		if u, err := url.Parse(s); err == nil {
			q := u.Query()
			q.Set("mode", "ro")
			u.RawQuery = q.Encode()
			return u.String()
		}
	}
	abs, err := filepath.Abs(s)
	if err != nil {
		abs = filepath.Clean(s)
	}
	return "file:" + filepath.ToSlash(abs) + "?mode=ro"
}

func (r *Registry) getSQLiteEntry(dsID string, conn store.DatasourceConnection) (*sqliteEntry, error) {
	r.mu.Lock()
	if e := r.sqliteDBs[dsID]; e != nil {
		r.mu.Unlock()
		return e, nil
	}
	r.mu.Unlock()
	dsn := strings.TrimSpace(conn.RawPath)
	if dsn == "" {
		dsn = strings.TrimSpace(conn.ConnectionString)
	}
	if dsn == "" || dsn == ":memory:" {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("SQLite datasource %q is not registered or lacks path", dsID))
	}
	if r.isProtectedSQLitePath(dsn) {
		return nil, berr.New(berr.CodeForbidden, "SQLite datasource cannot target the BastionSQL metadata database")
	}
	opened, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open SQLite datasource %q", dsID), err)
	}
	opened.SetMaxOpenConns(1)
	isFile := !strings.Contains(dsn, ":memory:") && !strings.Contains(dsn, "mode=memory")
	var roOpened *sql.DB
	if isFile {
		_, _ = opened.Exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`)
		if ro, roErr := sql.Open("sqlite", buildSQLiteReadOnlyDSN(dsn)); roErr == nil {
			ro.SetMaxOpenConns(min(max(runtime.NumCPU(), 2), 8))
			if _, pErr := ro.Exec(`PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;`); pErr == nil {
				roOpened = ro
			} else {
				_ = ro.Close()
			}
		}
	}
	r.mu.Lock()
	if e := r.sqliteDBs[dsID]; e != nil {
		r.mu.Unlock()
		_ = opened.Close()
		if roOpened != nil {
			_ = roOpened.Close()
		}
		return e, nil
	}
	entry := &sqliteEntry{db: opened, roDB: roOpened, owned: true}
	r.sqliteDBs[dsID] = entry
	r.mu.Unlock()
	return entry, nil
}

func (r *Registry) getSQLiteDB(dsID string, conn store.DatasourceConnection) (*sql.DB, error) {
	e, err := r.getSQLiteEntry(dsID, conn)
	if err != nil {
		return nil, err
	}
	return e.db, nil
}

func (r *Registry) execSQLiteReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, cleanSQL string, driverArgs []any, maxRows int) (QueryResult, error) {
	entry, err := r.getSQLiteEntry(dsID, conn)
	if err != nil {
		return QueryResult{}, err
	}
	boundedSQL := "SELECT * FROM (\n" + cleanSQL + "\n) AS bastion_bounded LIMIT ?"
	if entry.roDB != nil {
		rows, err := entry.roDB.QueryContext(ctx, boundedSQL, appendArg(driverArgs, maxRows+1)...)
		if err != nil {
			return QueryResult{}, wrapQueryErr(ctx, err, 0, "SQLite query failed")
		}
		defer func() { _ = rows.Close() }()
		return collectSQLRows(rows, maxRows, boundedSQL)
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	ensureConn := func() error {
		if entry.roConn != nil {
			return nil
		}
		c, err := entry.db.Conn(ctx)
		if err != nil {
			return berr.Internal(berr.CodeDatasourceUnavailable, fmt.Sprintf("Checkout SQLite connection %q", dsID), err)
		}
		if _, err := c.ExecContext(ctx, `PRAGMA query_only = ON;`); err != nil {
			_ = c.Close()
			return berr.Internal(berr.CodeExecutionFailed, "Enable SQLite query_only", err)
		}
		entry.roConn = c
		return nil
	}
	if err := ensureConn(); err != nil {
		return QueryResult{}, err
	}
	if entry.roStmts == nil {
		entry.roStmts = make(map[string]*sql.Stmt, 16)
	}
	stmt := entry.roStmts[boundedSQL]
	if stmt == nil {
		if len(entry.roStmts) >= 128 {
			for k, st := range entry.roStmts {
				_ = st.Close()
				delete(entry.roStmts, k)
			}
		}
		stmt, err = entry.roConn.PrepareContext(ctx, boundedSQL)
		if errors.Is(err, sql.ErrConnDone) {
			entry.releaseROConnLocked()
			if err = ensureConn(); err != nil {
				return QueryResult{}, err
			}
			entry.roStmts = make(map[string]*sql.Stmt, 16)
			stmt, err = entry.roConn.PrepareContext(ctx, boundedSQL)
		}
		if err != nil {
			return QueryResult{}, wrapQueryErr(ctx, err, 0, "SQLite query failed")
		}
		entry.roStmts[boundedSQL] = stmt
	}
	rows, err := stmt.QueryContext(ctx, appendArg(driverArgs, maxRows+1)...)
	if err != nil {
		_ = stmt.Close()
		delete(entry.roStmts, boundedSQL)
		return QueryResult{}, wrapQueryErr(ctx, err, 0, "SQLite query failed")
	}
	defer func() { _ = rows.Close() }()
	return collectSQLRows(rows, maxRows, boundedSQL)
}

func collectSQLRows(rows *sql.Rows, maxRows int, driverSQL string) (QueryResult, error) {
	return collectRows(rows, maxRows, 0, driverSQL)
}

// collectRows scans at most maxRows rows into the result. When countCap > 0 it
// keeps counting rows after maxRows until the cap is exceeded (reporting
// countCap+1), so a write can enforce an affected-row limit without buffering
// an unbounded result. With countCap == 0 it stops at the first extra row.
func collectRows(rows *sql.Rows, maxRows, countCap int, driverSQL string) (QueryResult, error) {
	cols, err := rows.Columns()
	if err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Read result columns", err)
	}
	outRows := make([]map[string]any, 0, min(maxRows, 64))
	dest := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range dest {
		ptrs[i] = &dest[i]
	}
	count, truncated := 0, false
	for rows.Next() {
		count++
		if countCap > 0 && count > countCap {
			truncated = true
			break
		}
		if count > maxRows {
			truncated = true
			if countCap == 0 {
				break
			}
			continue
		}
		if err := rows.Scan(ptrs...); err != nil {
			return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "Scan SQL row", err)
		}
		rm := make(map[string]any, len(cols))
		for i, col := range cols {
			rm[col] = normalizeSQLValue(dest[i])
		}
		outRows = append(outRows, rm)
	}
	if err := rows.Err(); err != nil {
		return QueryResult{}, berr.Internal(berr.CodeExecutionFailed, "SQL row iteration failed", err)
	}
	rowCount := len(outRows)
	if countCap > 0 {
		rowCount = count
	}
	return QueryResult{Rows: outRows, RowCount: rowCount, Truncated: truncated, DriverSQL: driverSQL}, nil
}

func normalizeSQLValue(v any) any {
	switch val := v.(type) {
	case pgtype.Numeric:
		if f, err := val.Float64Value(); err == nil && f.Valid {
			return f.Float64
		}
		return val
	case [16]byte:
		return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", val[0:4], val[4:6], val[6:8], val[8:10], val[10:16])
	case []byte:
		return string(val)
	case time.Time:
		return val.UTC().Format(time.RFC3339Nano)
	default:
		return val
	}
}

func wrapQueryErr(ctx context.Context, err error, timeoutMs int, msg string) error {
	if ctx.Err() != nil {
		return berr.New(berr.CodeTimeout, fmt.Sprintf("Query execution exceeded timeout limit of %d ms", timeoutMs), map[string]any{"retry": true})
	}
	return berr.Internal(berr.CodeExecutionFailed, msg, err)
}

func connFingerprint(conn store.DatasourceConnection) string {
	b, _ := json.Marshal(conn)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func buildPGConnString(conn store.DatasourceConnection) (string, string, error) {
	if conn.ConnectionString != "" {
		u, err := url.Parse(conn.ConnectionString)
		if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
			return "", "", berr.New(berr.CodeValidationFailed, "Invalid PostgreSQL connectionString")
		}
		if u.Query().Has("host") || strings.ContainsAny(u.Host, ",/") || u.Hostname() == "" {
			return "", "", berr.New(berr.CodeValidationFailed, "Multi-host or socket override PostgreSQL URLs are not permitted")
		}
		return conn.ConnectionString, u.Hostname(), nil
	}
	if conn.Host == "" || strings.ContainsAny(conn.Host, ",/") {
		return "", "", berr.New(berr.CodeValidationFailed, "Valid single PostgreSQL host is required")
	}
	port := conn.Port
	if port <= 0 {
		port = 5432
	}
	u := &url.URL{Scheme: "postgres", Host: net.JoinHostPort(conn.Host, strconv.Itoa(port)), Path: "/" + strings.TrimPrefix(conn.Database, "/")}
	if conn.User != "" {
		u.User = url.User(conn.User)
		if conn.Password != "" {
			u.User = url.UserPassword(conn.User, conn.Password)
		}
	}
	if conn.SSL != nil && conn.SSL.Enabled {
		m := conn.SSL.Mode
		if m == "" {
			m = "require"
		}
		u.RawQuery = "sslmode=" + url.QueryEscape(m)
	}
	return u.String(), conn.Host, nil
}

func buildMySQLDSN(conn store.DatasourceConnection, dialNet string, defaultPort ...int) (string, string, error) {
	portDefault := 3306
	if len(defaultPort) > 0 && defaultPort[0] > 0 {
		portDefault = defaultPort[0]
	}
	var cfg *mysql.Config
	var host string
	if raw := strings.TrimSpace(conn.ConnectionString); raw != "" {
		if strings.HasPrefix(raw, "mysql://") {
			u, err := url.Parse(raw)
			if err != nil || u.Hostname() == "" {
				return "", "", berr.New(berr.CodeValidationFailed, "Invalid MySQL connection URL")
			}
			port := u.Port()
			if port == "" {
				port = strconv.Itoa(portDefault)
			}
			cfg, host = mysql.NewConfig(), u.Hostname()
			if u.User != nil {
				cfg.User = u.User.Username()
				cfg.Passwd, _ = u.User.Password()
			}
			cfg.Addr, cfg.DBName = net.JoinHostPort(host, port), strings.TrimPrefix(u.Path, "/")
			if sm := u.Query().Get("ssl-mode"); sm != "" && !strings.EqualFold(sm, "DISABLED") {
				cfg.TLSConfig = "true"
			}
		} else {
			var err error
			if cfg, err = mysql.ParseDSN(raw); err != nil {
				return "", "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid MySQL DSN: %v", err))
			}
			host = cfg.Addr
			if h, _, sErr := net.SplitHostPort(cfg.Addr); sErr == nil {
				host = h
			}
		}
	} else {
		if conn.Host == "" {
			return "", "", berr.New(berr.CodeValidationFailed, "MySQL host is required")
		}
		port := conn.Port
		if port <= 0 {
			port = portDefault
		}
		host, cfg = conn.Host, mysql.NewConfig()
		cfg.User, cfg.Passwd, cfg.Addr, cfg.DBName = conn.User, conn.Password, net.JoinHostPort(host, strconv.Itoa(port)), conn.Database
		if conn.SSL != nil && conn.SSL.Enabled {
			cfg.TLSConfig = "true"
		}
	}
	cfg.Net, cfg.ParseTime, cfg.AllowAllFiles, cfg.MultiStatements = dialNet, true, false, false
	return cfg.FormatDSN(), host, nil
}
