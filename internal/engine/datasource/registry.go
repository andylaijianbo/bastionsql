package datasource

import (
	"context"
	"database/sql"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/sqlast"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	_ "modernc.org/sqlite"
)

var dialerSeq atomic.Uint64

// QueryResult represents a bounded read-only SQL execution result.
type QueryResult struct {
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"rowCount"`
	Truncated bool             `json:"truncated"`
	DriverSQL string           `json:"driverSql,omitempty"`
}

// Registry manages pooled DataSource connections for PostgreSQL, MySQL, and Demo/local SQLite,
// enforcing NetGuard IP pinning and read-only session isolation.
type Registry struct {
	store    store.Store
	netGuard *NetGuard

	mu         sync.Mutex
	pgPools    map[string]*pgPoolEntry
	mysqlDBs   map[string]*sqlDBEntry
	sqliteDBs  map[string]*sql.DB
	dialNetKey string
	dialOnce   sync.Once
}

type pgPoolEntry struct {
	fingerprint string
	pool        *pgxpool.Pool
}

type sqlDBEntry struct {
	fingerprint string
	db          *sql.DB
}

// NewRegistry creates a DataSource Registry backed by metadataStore and netGuard.
func NewRegistry(metadataStore store.Store, netGuard *NetGuard) *Registry {
	if netGuard == nil {
		netGuard = NewNetGuard(nil, false)
	}
	return &Registry{
		store:     metadataStore,
		netGuard:  netGuard,
		pgPools:   make(map[string]*pgPoolEntry),
		mysqlDBs:  make(map[string]*sqlDBEntry),
		sqliteDBs: make(map[string]*sql.DB),
	}
}

// RegisterSQLiteDB attaches an existing in-memory or local SQLite *sql.DB (used by bastionsql demo and tests).
func (r *Registry) RegisterSQLiteDB(dsID string, db *sql.DB) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sqliteDBs[dsID] = db
}

// GetMetadata returns the safe non-secret datasource record from the Store.
func (r *Registry) GetMetadata(ctx context.Context, dsID string) (*store.DatasourceRecord, error) {
	rec, _, err := r.store.GetDatasource(ctx, dsID)
	return rec, err
}

// ExecuteReadOnly runs a bounded, read-only SQL query against dsID with ordered driverArgs.
func (r *Registry) ExecuteReadOnly(
	ctx context.Context,
	dsID string,
	driverSQL string,
	driverArgs []any,
	timeoutMs int,
	maxRows int,
) (QueryResult, error) {
	if maxRows <= 0 {
		maxRows = 100
	}
	if timeoutMs <= 0 {
		timeoutMs = 3000
	}

	rec, connCfg, err := r.store.GetDatasource(ctx, dsID)
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Failed to load datasource %q: %v", dsID, err), map[string]any{"retry": true})
	}
	if rec == nil || connCfg == nil {
		return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is not registered", dsID), map[string]any{"retry": false})
	}
	if rec.Status == "unavailable" {
		return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Data source %q is currently unavailable", dsID), map[string]any{"retry": true})
	}

	dialect := sqlast.NormalizeDialect(rec.Dialect)
	cleanSQL, err := sqlast.StripTrailingSemicolon(driverSQL, dialect)
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeSQLRejected, err.Error())
	}

	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	switch dialect {
	case "postgresql":
		return r.execPGReadOnly(qCtx, dsID, *connCfg, cleanSQL, driverArgs, timeoutMs, maxRows)
	case "mysql":
		return r.execMySQLReadOnly(qCtx, dsID, *connCfg, cleanSQL, driverArgs, maxRows)
	case "sqlite":
		return r.execSQLiteReadOnly(qCtx, dsID, *connCfg, cleanSQL, driverArgs, maxRows)
	default:
		return QueryResult{}, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Unsupported dialect %q", rec.Dialect))
	}
}

// Close releases all pooled DataSource connections owned by this Registry.
func (r *Registry) Close() error {
	r.mu.Lock()
	pg := r.pgPools
	my := r.mysqlDBs
	r.pgPools = make(map[string]*pgPoolEntry)
	r.mysqlDBs = make(map[string]*sqlDBEntry)
	r.mu.Unlock()

	for _, entry := range pg {
		entry.pool.Close()
	}
	for _, entry := range my {
		_ = entry.db.Close()
	}
	return nil
}

func (r *Registry) getPGPool(ctx context.Context, dsID string, conn store.DatasourceConnection) (*pgxpool.Pool, error) {
	connStr, host, err := buildPGConnString(conn)
	if err != nil {
		return nil, err
	}
	if err := r.netGuard.ValidateHost(host); err != nil {
		return nil, err
	}

	r.mu.Lock()
	if existing, ok := r.pgPools[dsID]; ok && existing.fingerprint == connStr {
		r.mu.Unlock()
		return existing.pool, nil
	}
	r.mu.Unlock()

	cfg, err := pgxpool.ParseConfig(connStr)
	if err != nil {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid PostgreSQL connection configuration: %v", err))
	}
	cfg.MaxConns = 10
	cfg.ConnConfig.ConnectTimeout = 5 * time.Second
	cfg.ConnConfig.DialFunc = r.netGuard.DialContext
	if conn.SSL != nil && conn.SSL.Enabled {
		tlsCfg, _, tErr := BuildTLSConfig(host, conn.SSL)
		if tErr != nil {
			return nil, tErr
		}
		cfg.ConnConfig.TLSConfig = tlsCfg
	}

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot initialize PostgreSQL pool for %q: %v", dsID, err), map[string]any{"retry": true})
	}

	r.mu.Lock()
	if prev, ok := r.pgPools[dsID]; ok {
		prev.pool.Close()
	}
	r.pgPools[dsID] = &pgPoolEntry{fingerprint: connStr, pool: pool}
	r.mu.Unlock()
	return pool, nil
}

func (r *Registry) execPGReadOnly(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
	timeoutMs int,
	maxRows int,
) (QueryResult, error) {
	pool, err := r.getPGPool(ctx, dsID, conn)
	if err != nil {
		return QueryResult{}, err
	}

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot open read-only PG transaction on %q: %v", dsID, err), map[string]any{"retry": true})
	}
	defer func() { _ = tx.Rollback(context.Background()) }()

	if _, err := tx.Exec(ctx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, timeoutMs)); err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Failed to apply statement_timeout: %v", err))
	}

	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT $%d", cleanSQL, len(driverArgs)+1)
	args := append(append([]any(nil), driverArgs...), maxRows+1)

	rows, err := tx.Query(ctx, boundedSQL, args...)
	if err != nil {
		if ctx.Err() != nil {
			return QueryResult{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Query execution exceeded timeout limit of %d ms", timeoutMs), map[string]any{"retry": true})
		}
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Database query execution failed: %v", err))
	}
	defer rows.Close()

	descs := rows.FieldDescriptions()
	outRows := make([]map[string]any, 0, maxRows)
	truncated := false

	for rows.Next() {
		if len(outRows) >= maxRows {
			truncated = true
			break
		}
		vals, err := rows.Values()
		if err != nil {
			return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Read PG row values: %v", err))
		}
		rowMap := make(map[string]any, len(descs))
		for i, fd := range descs {
			rowMap[string(fd.Name)] = normalizePGValue(vals[i])
		}
		outRows = append(outRows, rowMap)
	}
	if err := rows.Err(); err != nil {
		if ctx.Err() != nil {
			return QueryResult{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Query execution exceeded timeout limit of %d ms", timeoutMs), map[string]any{"retry": true})
		}
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Database query iteration failed: %v", err))
	}
	rows.Close()

	if err := tx.Commit(ctx); err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Commit PG read-only transaction: %v", err))
	}

	return QueryResult{
		Rows:      outRows,
		RowCount:  len(outRows),
		Truncated: truncated,
		DriverSQL: boundedSQL,
	}, nil
}

func (r *Registry) ensureMySQLDialer() string {
	r.dialOnce.Do(func() {
		name := fmt.Sprintf("bastion_tcp_%d", dialerSeq.Add(1))
		mysql.RegisterDialContext(name, func(ctx context.Context, addr string) (net.Conn, error) {
			return r.netGuard.DialContext(ctx, "tcp", addr)
		})
		r.dialNetKey = name
	})
	return r.dialNetKey
}

func (r *Registry) getMySQLDB(dsID string, conn store.DatasourceConnection) (*sql.DB, error) {
	dialNet := r.ensureMySQLDialer()
	dsn, host, err := buildMySQLDSN(conn, dialNet)
	if err != nil {
		return nil, err
	}
	if conn.SSL != nil && conn.SSL.Enabled {
		tlsCfg, tlsKey, tErr := BuildTLSConfig(host, conn.SSL)
		if tErr != nil {
			return nil, tErr
		}
		if tlsCfg != nil {
			if err := mysql.RegisterTLSConfig(tlsKey, tlsCfg); err != nil {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Register MySQL TLS config: %v", err))
			}
			mCfg, _ := mysql.ParseDSN(dsn)
			if mCfg != nil {
				mCfg.TLSConfig = tlsKey
				dsn = mCfg.FormatDSN()
			}
		}
	}
	if err := r.netGuard.ValidateHost(host); err != nil {
		return nil, err
	}

	r.mu.Lock()
	if existing, ok := r.mysqlDBs[dsID]; ok && existing.fingerprint == dsn {
		r.mu.Unlock()
		return existing.db, nil
	}
	r.mu.Unlock()

	db, err := sql.Open("mysql", dsn)
	if err != nil {
		return nil, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot open MySQL pool for %q: %v", dsID, err), map[string]any{"retry": true})
	}
	db.SetMaxOpenConns(10)
	db.SetConnMaxIdleTime(30 * time.Second)

	r.mu.Lock()
	if prev, ok := r.mysqlDBs[dsID]; ok {
		_ = prev.db.Close()
	}
	r.mysqlDBs[dsID] = &sqlDBEntry{fingerprint: dsn, db: db}
	r.mu.Unlock()
	return db, nil
}

func (r *Registry) execMySQLReadOnly(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
	maxRows int,
) (QueryResult, error) {
	db, err := r.getMySQLDB(dsID, conn)
	if err != nil {
		return QueryResult{}, err
	}

	sqlConn, err := db.Conn(ctx)
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Cannot checkout MySQL connection for %q: %v", dsID, err), map[string]any{"retry": true})
	}
	defer func() { _ = sqlConn.Close() }()

	if _, err := sqlConn.ExecContext(ctx, "SET SESSION TRANSACTION READ ONLY"); err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Failed to set MySQL read-only session: %v", err))
	}
	tx, err := sqlConn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Failed to begin MySQL read-only tx: %v", err))
	}
	defer func() { _ = tx.Rollback() }()

	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT ?", cleanSQL)
	args := append(append([]any(nil), driverArgs...), maxRows+1)

	rows, err := tx.QueryContext(ctx, boundedSQL, args...)
	if err != nil {
		if ctx.Err() != nil {
			return QueryResult{}, berr.New(berr.CodeTimeout, "MySQL query execution timed out", map[string]any{"retry": true})
		}
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("MySQL query execution failed: %v", err))
	}
	defer func() { _ = rows.Close() }()

	res, err := collectSQLRows(rows, maxRows, boundedSQL)
	if err != nil {
		return QueryResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Commit MySQL read-only tx: %v", err))
	}
	return res, nil
}

func (r *Registry) execSQLiteReadOnly(
	ctx context.Context,
	dsID string,
	conn store.DatasourceConnection,
	cleanSQL string,
	driverArgs []any,
	maxRows int,
) (QueryResult, error) {
	r.mu.Lock()
	db := r.sqliteDBs[dsID]
	r.mu.Unlock()

	if db == nil {
		dsn := conn.RawPath
		if dsn == "" {
			dsn = conn.Database
		}
		if dsn == "" {
			return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("SQLite datasource %q has no path or registered handle", dsID))
		}
		opened, err := sql.Open("sqlite", dsn)
		if err != nil {
			return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Open SQLite datasource %q: %v", dsID, err))
		}
		opened.SetMaxOpenConns(1)
		r.mu.Lock()
		r.sqliteDBs[dsID] = opened
		r.mu.Unlock()
		db = opened
	}

	sqlConn, err := db.Conn(ctx)
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeDatasourceUnavailable, fmt.Sprintf("Checkout SQLite connection %q: %v", dsID, err))
	}
	defer func() { _ = sqlConn.Close() }()

	if _, err := sqlConn.ExecContext(ctx, `PRAGMA query_only = ON;`); err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Enable SQLite query_only: %v", err))
	}
	defer func() {
		_, _ = sqlConn.ExecContext(context.Background(), `PRAGMA query_only = OFF;`)
	}()

	boundedSQL := fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT ?", cleanSQL)
	args := append(append([]any(nil), driverArgs...), maxRows+1)

	rows, err := sqlConn.QueryContext(ctx, boundedSQL, args...)
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("SQLite query failed: %v", err))
	}
	defer func() { _ = rows.Close() }()

	return collectSQLRows(rows, maxRows, boundedSQL)
}

func collectSQLRows(rows *sql.Rows, maxRows int, driverSQL string) (QueryResult, error) {
	cols, err := rows.Columns()
	if err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Read result columns: %v", err))
	}
	outRows := make([]map[string]any, 0, maxRows)
	truncated := false

	for rows.Next() {
		if len(outRows) >= maxRows {
			truncated = true
			break
		}
		dest := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range dest {
			ptrs[i] = &dest[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Scan SQL row: %v", err))
		}
		rowMap := make(map[string]any, len(cols))
		for i, col := range cols {
			rowMap[col] = normalizeSQLValue(dest[i])
		}
		outRows = append(outRows, rowMap)
	}
	if err := rows.Err(); err != nil {
		return QueryResult{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Iterate SQL rows: %v", err))
	}

	return QueryResult{
		Rows:      outRows,
		RowCount:  len(outRows),
		Truncated: truncated,
		DriverSQL: driverSQL,
	}, nil
}

func normalizeSQLValue(v any) any {
	switch val := v.(type) {
	case []byte:
		return string(val)
	case time.Time:
		return val.UTC().Format(time.RFC3339Nano)
	default:
		return val
	}
}

func normalizePGValue(v any) any {
	switch val := v.(type) {
	case pgtype.Numeric:
		if !val.Valid {
			return nil
		}
		if f, err := val.Float64Value(); err == nil && f.Valid {
			return f.Float64
		}
		return fmt.Sprint(val)
	case [16]byte:
		return fmt.Sprintf("%x-%x-%x-%x-%x", val[0:4], val[4:6], val[6:8], val[8:10], val[10:16])
	case []byte:
		return string(val)
	case time.Time:
		return val.UTC().Format(time.RFC3339Nano)
	default:
		return val
	}
}

func buildPGConnString(conn store.DatasourceConnection) (string, string, error) {
	if conn.ConnectionString != "" {
		u, err := url.Parse(conn.ConnectionString)
		if err != nil {
			return "", "", berr.New(berr.CodeValidationFailed, "Invalid PostgreSQL connectionString")
		}
		if u.Scheme != "postgres" && u.Scheme != "postgresql" {
			return "", "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported PostgreSQL scheme %q", u.Scheme))
		}
		return conn.ConnectionString, u.Hostname(), nil
	}
	host := conn.Host
	if host == "" {
		return "", "", berr.New(berr.CodeValidationFailed, "PostgreSQL host is required")
	}
	port := conn.Port
	if port <= 0 {
		port = 5432
	}
	u := &url.URL{
		Scheme: "postgres",
		Host:   fmt.Sprintf("%s:%d", host, port),
		Path:   "/" + strings.TrimPrefix(conn.Database, "/"),
	}
	if conn.User != "" {
		if conn.Password != "" {
			u.User = url.UserPassword(conn.User, conn.Password)
		} else {
			u.User = url.User(conn.User)
		}
	}
	q := u.Query()
	if conn.SSL != nil && conn.SSL.Enabled {
		mode := conn.SSL.Mode
		if mode == "" {
			mode = "require"
		}
		q.Set("sslmode", mode)
	}
	u.RawQuery = q.Encode()
	return u.String(), host, nil
}

func buildMySQLDSN(conn store.DatasourceConnection, dialNet string) (string, string, error) {
	if conn.ConnectionString != "" {
		raw := strings.TrimSpace(conn.ConnectionString)
		var cfg *mysql.Config
		var err error
		if strings.HasPrefix(raw, "mysql://") {
			u, perr := url.Parse(raw)
			if perr != nil {
				return "", "", berr.New(berr.CodeValidationFailed, "Invalid MySQL connection URL")
			}
			port := u.Port()
			if port == "" {
				port = "3306"
			}
			pwd, _ := u.User.Password()
			cfg = mysql.NewConfig()
			cfg.User = u.User.Username()
			cfg.Passwd = pwd
			cfg.Net = dialNet
			cfg.Addr = u.Hostname() + ":" + port
			cfg.DBName = strings.TrimPrefix(u.Path, "/")
			cfg.ParseTime = true
			if sslMode := u.Query().Get("ssl-mode"); sslMode != "" && !strings.EqualFold(sslMode, "DISABLED") {
				cfg.TLSConfig = "true"
			}
			return cfg.FormatDSN(), u.Hostname(), nil
		}
		cfg, err = mysql.ParseDSN(raw)
		if err != nil {
			return "", "", berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid MySQL DSN: %v", err))
		}
		host := cfg.Addr
		if idx := strings.LastIndexByte(host, ':'); idx > 0 {
			host = host[:idx]
		}
		cfg.Net = dialNet
		cfg.ParseTime = true
		return cfg.FormatDSN(), host, nil
	}

	host := conn.Host
	if host == "" {
		return "", "", berr.New(berr.CodeValidationFailed, "MySQL host is required")
	}
	port := conn.Port
	if port <= 0 {
		port = 3306
	}
	cfg := mysql.NewConfig()
	cfg.User = conn.User
	cfg.Passwd = conn.Password
	cfg.Net = dialNet
	cfg.Addr = host + ":" + strconv.Itoa(port)
	cfg.DBName = conn.Database
	cfg.ParseTime = true
	if conn.SSL != nil && conn.SSL.Enabled {
		cfg.TLSConfig = "true"
	}
	return cfg.FormatDSN(), host, nil
}
