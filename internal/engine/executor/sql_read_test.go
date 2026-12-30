package executor_test

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"os"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/datasource"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/crypto"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/migrations"
	"github.com/andylaijianbo/bastionsql/v2/internal/store/sqlite"
	_ "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgxpool"
	_ "modernc.org/sqlite"
)

func setupTestHarness(t *testing.T) (*sqlite.Store, *datasource.Registry, *executor.Registry) {
	t.Helper()
	ctx := context.Background()
	kr, err := crypto.NewKeyRing("k1", []byte("test-secret-key-32-bytes-minimum"))
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	st, err := sqlite.NewStore(ctx, ":memory:", migrations.FS, kr, []byte("test-hmac-key-32-bytes-minimum!!"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	an, err := sqlast.NewAnalyzer(128, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	guard := datasource.NewNetGuard([]string{"127.0.0.1", "localhost"}, true)
	dsReg := datasource.NewRegistry(st, guard)
	t.Cleanup(func() { _ = dsReg.Close() })

	execReg := executor.NewRegistry(executor.NewSQLReadExecutor(dsReg, an))
	return st, dsReg, execReg
}

func TestSQLReadSQLiteAndFailClosedChecks(t *testing.T) {
	ctx := context.Background()
	st, dsReg, execReg := setupTestHarness(t)

	// Open demo-like SQLite business DB
	bizDB, err := sql.Open("sqlite", "file:sqlread_biz?mode=memory&cache=shared")
	if err != nil {
		t.Fatalf("open sqlite biz: %v", err)
	}
	defer func() { _ = bizDB.Close() }()
	if _, err := bizDB.Exec(`
		CREATE TABLE orders (order_id TEXT PRIMARY KEY, status TEXT NOT NULL, amount REAL NOT NULL);
		INSERT INTO orders VALUES ('ord-1', 'paid', 120.5), ('ord-2', 'paid', 80.0), ('ord-3', 'pending', 50.0);
	`); err != nil {
		t.Fatalf("seed sqlite biz: %v", err)
	}

	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID:          "demo-sqlite",
		Name:        "Demo SQLite",
		Dialect:     "sqlite",
		Environment: "prod",
		Status:      "connected",
	}, store.DatasourceConnection{RawPath: ":memory:"}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}
	dsReg.RegisterSQLiteDB("demo-sqlite", bizDB)

	out, err := execReg.Execute(ctx, executor.ExecutionContext{
		APIID:        "orders",
		Environment:  "prod",
		Kind:         contract.KindSQLRead,
		DataSourceID: "demo-sqlite",
		SQL:          "SELECT order_id, status, amount FROM orders WHERE status = :status ORDER BY order_id ASC",
		Params:       map[string]any{"status": "paid"},
		MaxRows:      1,
		TimeoutMs:    3000,
	})
	if err != nil {
		t.Fatalf("Execute sqlite sql-read: %v", err)
	}
	if out.RowCount != 1 || !out.Truncated || out.Rows[0]["order_id"] != "ord-1" {
		t.Fatalf("unexpected sqlite outcome: %#v", out)
	}

	// Environment parity rejection
	if _, err := execReg.Execute(ctx, executor.ExecutionContext{
		APIID:        "orders",
		Environment:  "test",
		Kind:         contract.KindSQLRead,
		DataSourceID: "demo-sqlite",
		SQL:          "SELECT order_id FROM orders",
	}); err == nil {
		t.Fatal("expected environment mismatch rejection")
	}

	// Unknown capability kind fails closed
	if _, err := execReg.Execute(ctx, executor.ExecutionContext{Kind: "python-transform"}); err == nil {
		t.Fatal("expected unknown capability kind rejection")
	}
}

func TestSQLReadRealPostgres16Integration(t *testing.T) {
	pgURL := os.Getenv("BASTION_TEST_PG_URL")
	if pgURL == "" {
		t.Skip("BASTION_TEST_PG_URL not set; skipping real PG 16 sql-read integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var rb [4]byte
	_, _ = rand.Read(rb[:])
	tbl := "orders_m1_" + hex.EncodeToString(rb[:])

	pool, err := pgxpool.New(ctx, pgURL)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	if _, err := pool.Exec(ctx, `CREATE TABLE "`+tbl+`" (order_id TEXT PRIMARY KEY, status TEXT NOT NULL, amount NUMERIC(10,2) NOT NULL)`); err != nil {
		t.Fatalf("create pg test table: %v", err)
	}
	defer func() { _, _ = pool.Exec(context.Background(), `DROP TABLE IF EXISTS "`+tbl+`"`) }()

	if _, err := pool.Exec(ctx, `INSERT INTO "`+tbl+`" VALUES ('ord-101','paid',125.50), ('ord-102','paid',88.00), ('ord-103','pending',40.00)`); err != nil {
		t.Fatalf("seed pg test table: %v", err)
	}

	st, _, execReg := setupTestHarness(t)
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID:          "pg-biz",
		Name:        "PG 16 Business",
		Dialect:     "postgresql",
		Environment: "prod",
		Status:      "connected",
	}, store.DatasourceConnection{ConnectionString: pgURL}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}

	// Valid :param query with ::text cast and maxRows=1 truncation
	out, err := execReg.Execute(ctx, executor.ExecutionContext{
		APIID:        "pg-orders",
		Environment:  "prod",
		Kind:         contract.KindSQLRead,
		DataSourceID: "pg-biz",
		SQL:          `SELECT order_id, status::text AS status_txt, amount FROM "` + tbl + `" WHERE status = :status ORDER BY order_id ASC`,
		Params:       map[string]any{"status": "paid"},
		MaxRows:      1,
		TimeoutMs:    3000,
	})
	if err != nil {
		t.Fatalf("PG Execute failed: %v", err)
	}
	if out.RowCount != 1 || !out.Truncated || out.Rows[0]["order_id"] != "ord-101" || out.Rows[0]["status_txt"] != "paid" {
		t.Fatalf("unexpected PG outcome: %#v", out)
	}

	// AST rejection matrix against PG datasource
	for _, badSQL := range []string{
		`DELETE FROM "` + tbl + `" WHERE order_id = :status`,
		`WITH d AS (DELETE FROM "` + tbl + `" RETURNING *) SELECT * FROM d`,
		`SELECT * FROM "` + tbl + `" WHERE status = :status FOR UPDATE`,
		`SELECT pg_sleep(1), order_id FROM "` + tbl + `" WHERE status = :status`,
	} {
		_, err := execReg.Execute(ctx, executor.ExecutionContext{
			APIID:        "pg-bad",
			Environment:  "prod",
			Kind:         contract.KindSQLRead,
			DataSourceID: "pg-biz",
			SQL:          badSQL,
			Params:       map[string]any{"status": "paid"},
		})
		be, ok := berr.AsBastionError(err)
		if !ok || be.Code != berr.CodeSQLRejected {
			t.Fatalf("expected BASTION_SQL_REJECTED for %q, got err=%v", badSQL, err)
		}
	}
}

func TestSQLReadRealMySQL84Integration(t *testing.T) {
	mysqlURL := os.Getenv("BASTION_TEST_MYSQL_URL")
	if mysqlURL == "" {
		t.Skip("BASTION_TEST_MYSQL_URL not set; skipping real MySQL 8.4 sql-read integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Setup table directly via go-sql-driver/mysql
	st, _, execReg := setupTestHarness(t)
	if err := st.UpsertDatasource(ctx, store.DatasourceRecord{
		ID:          "mysql-biz",
		Name:        "MySQL 8.4 Business",
		Dialect:     "mysql",
		Environment: "prod",
		Status:      "connected",
	}, store.DatasourceConnection{ConnectionString: mysqlURL}); err != nil {
		t.Fatalf("UpsertDatasource: %v", err)
	}

	var rb [4]byte
	_, _ = rand.Read(rb[:])
	tbl := "orders_m1_" + hex.EncodeToString(rb[:])

	// Extract DSN from mysql:// URL for setup
	_, connCfg, err := st.GetDatasource(ctx, "mysql-biz")
	if err != nil || connCfg == nil {
		t.Fatalf("GetDatasource: %v", err)
	}
	rawSetupDSN := mysqlURLToSetupDSN(t, mysqlURL)
	setupDB, err := sql.Open("mysql", rawSetupDSN)
	if err != nil {
		t.Fatalf("sql.Open mysql: %v", err)
	}
	defer func() { _ = setupDB.Close() }()

	if _, err := setupDB.ExecContext(ctx, "CREATE TABLE `"+tbl+"` (order_id VARCHAR(64) PRIMARY KEY, status VARCHAR(32) NOT NULL, amount DECIMAL(10,2) NOT NULL)"); err != nil {
		t.Fatalf("create mysql table: %v", err)
	}
	defer func() { _, _ = setupDB.ExecContext(context.Background(), "DROP TABLE IF EXISTS `"+tbl+"`") }()

	if _, err := setupDB.ExecContext(ctx, "INSERT INTO `"+tbl+"` VALUES ('ord-201','paid',210.00), ('ord-202','paid',99.50), ('ord-203','pending',10.00)"); err != nil {
		t.Fatalf("seed mysql table: %v", err)
	}

	out, err := execReg.Execute(ctx, executor.ExecutionContext{
		APIID:        "mysql-orders",
		Environment:  "prod",
		Kind:         contract.KindSQLRead,
		DataSourceID: "mysql-biz",
		SQL:          "SELECT order_id, status, amount FROM `" + tbl + "` WHERE status = :status ORDER BY order_id ASC",
		Params:       map[string]any{"status": "paid"},
		MaxRows:      1,
		TimeoutMs:    3000,
	})
	if err != nil {
		t.Fatalf("MySQL Execute failed: %v", err)
	}
	if out.RowCount != 1 || !out.Truncated || out.Rows[0]["order_id"] != "ord-201" || out.Rows[0]["status"] != "paid" {
		t.Fatalf("unexpected MySQL outcome: %#v", out)
	}

	// MySQL AST rejection matrix
	for _, badSQL := range []string{
		"DELETE FROM `" + tbl + "` WHERE status = :status",
		"SELECT * FROM `" + tbl + "` WHERE status = :status FOR UPDATE",
		"SELECT benchmark(1000, md5('a')) FROM `" + tbl + "` WHERE status = :status",
		"SELECT * FROM `" + tbl + "` INTO OUTFILE '/tmp/evil.csv'",
	} {
		_, err := execReg.Execute(ctx, executor.ExecutionContext{
			APIID:        "mysql-bad",
			Environment:  "prod",
			Kind:         contract.KindSQLRead,
			DataSourceID: "mysql-biz",
			SQL:          badSQL,
			Params:       map[string]any{"status": "paid"},
		})
		be, ok := berr.AsBastionError(err)
		if !ok || be.Code != berr.CodeSQLRejected {
			t.Fatalf("expected BASTION_SQL_REJECTED for %q, got err=%v", badSQL, err)
		}
	}
}

func mysqlURLToSetupDSN(t *testing.T, raw string) string {
	t.Helper()
	// Convert mysql://user:pass@host:port/db?... to go-sql-driver DSN
	if len(raw) > 8 && raw[:8] == "mysql://" {
		rest := raw[8:]
		at := -1
		for i := 0; i < len(rest); i++ {
			if rest[i] == '@' {
				at = i
				break
			}
		}
		if at < 0 {
			t.Fatalf("unexpected mysql url: %s", raw)
		}
		userInfo := rest[:at]
		hostAndDB := rest[at+1:]
		slash := -1
		for i := 0; i < len(hostAndDB); i++ {
			if hostAndDB[i] == '/' {
				slash = i
				break
			}
		}
		addr := hostAndDB
		dbPart := ""
		if slash >= 0 {
			addr = hostAndDB[:slash]
			dbPart = hostAndDB[slash+1:]
			for i := 0; i < len(dbPart); i++ {
				if dbPart[i] == '?' {
					dbPart = dbPart[:i]
					break
				}
			}
		}
		return userInfo + "@tcp(" + addr + ")/" + dbPart + "?parseTime=true"
	}
	return raw
}
