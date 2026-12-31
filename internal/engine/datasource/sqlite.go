package datasource

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type sqliteEntry struct {
	dsn     string
	db      *sql.DB
	roDB    *sql.DB
	owned   bool
	mu      sync.Mutex
	roConn  *sql.Conn
	roStmts map[string]*sql.Stmt
}

// retireSQLitePool closes replaced/evicted pools after a grace period so
// in-flight queries on the old handle are not cut off with "database is closed".
func retireSQLitePoolAsync(e *sqliteEntry) {
	if e != nil {
		time.AfterFunc(30*time.Second, e.closeAll)
	}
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

func (r *Registry) RegisterSQLiteDB(dsID string, db *sql.DB) {
	r.mu.Lock()
	old := r.sqliteDBs[dsID]
	r.sqliteDBs[dsID] = &sqliteEntry{db: db}
	r.mu.Unlock()
	retireSQLitePoolAsync(old)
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
	if e := r.sqliteDBs[dsID]; e != nil && (!e.owned || e.dsn == "") {
		r.mu.Unlock()
		return e, nil
	} else if e != nil {
		dsnNow := strings.TrimSpace(conn.RawPath)
		if dsnNow == "" {
			dsnNow = strings.TrimSpace(conn.ConnectionString)
		}
		if e.dsn == dsnNow {
			r.mu.Unlock()
			return e, nil
		}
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
		roDSN := buildSQLiteReadOnlyDSN(dsn)
		if u, uErr := url.Parse(roDSN); uErr == nil {
			q := u.Query()
			q.Set("mode", "ro")
			q.Add("_pragma", "busy_timeout(5000)")
			q.Add("_pragma", "query_only(1)")
			u.RawQuery = q.Encode()
			roDSN = u.String()
		}
		if ro, roErr := sql.Open("sqlite", roDSN); roErr == nil {
			ro.SetMaxOpenConns(min(max(runtime.NumCPU(), 2), 8))
			ro.SetConnMaxLifetime(0)
			if pErr := ro.Ping(); pErr == nil {
				roOpened = ro
			} else {
				_ = ro.Close()
			}
		}
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		_ = opened.Close()
		if roOpened != nil {
			_ = roOpened.Close()
		}
		return nil, errRegistryClosed()
	}
	if e := r.sqliteDBs[dsID]; e != nil && (!e.owned || e.dsn == dsn) {
		r.mu.Unlock()
		_ = opened.Close()
		if roOpened != nil {
			_ = roOpened.Close()
		}
		return e, nil
	}
	old := r.sqliteDBs[dsID]
	entry := &sqliteEntry{dsn: dsn, db: opened, roDB: roOpened, owned: true}
	r.sqliteDBs[dsID] = entry
	r.mu.Unlock()
	retireSQLitePoolAsync(old)
	return entry, nil
}

func (r *Registry) execSQLiteReadOnly(ctx context.Context, dsID string, conn store.DatasourceConnection, cleanSQL string, driverArgs []any, maxRows int) (QueryResult, error) {
	entry, err := r.getSQLiteEntry(dsID, conn)
	if err != nil {
		return QueryResult{}, err
	}
	timeoutMs := 0
	if dl, ok := ctx.Deadline(); ok {
		timeoutMs = max(int(time.Until(dl).Milliseconds()), 1)
	}
	boundedSQL := "SELECT * FROM (\n" + cleanSQL + "\n) AS bastion_bounded LIMIT ?"
	if entry.roDB != nil {
		rows, err := entry.roDB.QueryContext(ctx, boundedSQL, appendArg(driverArgs, maxRows+1)...)
		if err != nil {
			return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "SQLite query failed")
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
			if ctx.Err() != nil {
				return wrapQueryErr(ctx, err, timeoutMs, "")
			}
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
			return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "SQLite query failed")
		}
		entry.roStmts[boundedSQL] = stmt
	}
	rows, err := stmt.QueryContext(ctx, appendArg(driverArgs, maxRows+1)...)
	if err != nil {
		_ = stmt.Close()
		delete(entry.roStmts, boundedSQL)
		return QueryResult{}, wrapQueryErr(ctx, err, timeoutMs, "SQLite query failed")
	}
	defer func() { _ = rows.Close() }()
	return collectSQLRows(rows, maxRows, boundedSQL)
}
