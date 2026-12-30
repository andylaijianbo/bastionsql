package datasource

import (
	"strings"
	"testing"

	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func TestDriverKindForConnectors(t *testing.T) {
	cases := map[string]string{
		"":              "postgresql",
		"postgresql":    "postgresql",
		"postgres":      "postgresql",
		" PG ":          "postgresql",
		"mysql":         "mysql",
		"mariadb":       "mysql",
		"tidb":          "mysql",
		"starrocks":     "starrocks",
		"doris":         "starrocks",
		" StarRocks ":   "starrocks",
		"sqlite":        "sqlite",
		"sqlite3":       "sqlite",
		"clickhouse":    "clickhouse",
		"ch":            "clickhouse",
		"trino":         "trino",
		"presto":        "trino",
		"sqlserver":     "sqlserver",
		"mssql":         "sqlserver",
		"oracle":        "oracle",
		"ora":           "oracle",
		"http":          "http",
		"http-upstream": "http",
		"http_upstream": "http",
		" HTTP ":        "http",
		" Unknown ":     "unknown",
	}
	for input, want := range cases {
		if got := driverKind(input); got != want {
			t.Fatalf("driverKind(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestBuildClickHouseOptions(t *testing.T) {
	opts, host, err := buildClickHouseOptions(store.DatasourceConnection{
		Host: "ch.example.com", Port: 9000, Database: "analytics", User: "reader", Password: "secret",
	}, false)
	if err != nil {
		t.Fatalf("host options: %v", err)
	}
	if host != "ch.example.com" || len(opts.Addr) != 1 || opts.Addr[0] != "ch.example.com:9000" {
		t.Fatalf("unexpected clickhouse addr: host=%q addrs=%v", host, opts.Addr)
	}
	if opts.Auth.Database != "analytics" || opts.Auth.Username != "reader" || opts.Auth.Password != "secret" {
		t.Fatalf("unexpected clickhouse auth: %+v", opts.Auth)
	}

	opts, _, err = buildClickHouseOptions(store.DatasourceConnection{Host: "ch.example.com"}, false)
	if err != nil || opts.Addr[0] != "ch.example.com:9000" {
		t.Fatalf("default clickhouse port: opts=%+v err=%v", opts, err)
	}

	opts, _, err = buildClickHouseOptions(store.DatasourceConnection{Host: "ch.example.com", SSL: &store.DatasourceSSL{Enabled: true}}, false)
	if err != nil || opts.Addr[0] != "ch.example.com:9440" || opts.TLS == nil {
		t.Fatalf("TLS clickhouse options: opts=%+v err=%v", opts, err)
	}

	opts, host, err = buildClickHouseOptions(store.DatasourceConnection{
		ConnectionString: "clickhouse://reader:secret@ch.example.com:9000/analytics",
	}, false)
	if err != nil || host != "ch.example.com" || opts.Addr[0] != "ch.example.com:9000" || opts.Auth.Database != "analytics" {
		t.Fatalf("DSN clickhouse options: host=%q opts=%+v err=%v", host, opts, err)
	}

	opts, host, err = buildClickHouseOptions(store.DatasourceConnection{
		ConnectionString: "clickhouse://reader@ch.example.com/analytics",
	}, false)
	if err != nil || host != "ch.example.com" || opts.Addr[0] != "ch.example.com:9000" {
		t.Fatalf("DSN without port: host=%q opts=%+v err=%v", host, opts, err)
	}

	if _, _, err := buildClickHouseOptions(store.DatasourceConnection{
		ConnectionString: "clickhouse://reader@a.example.com:9000,b.example.com:9000/analytics",
	}, false); err == nil {
		t.Fatal("expected multi-host ClickHouse DSN to be rejected")
	}
}

func TestBuildTrinoDSN(t *testing.T) {
	dsn, host, tlsCfg, err := buildTrinoDSN(store.DatasourceConnection{
		Host: "trino.example.com", Database: "hive", User: "analyst",
	}, false)
	if err != nil {
		t.Fatalf("Trino host fields: %v", err)
	}
	if host != "trino.example.com" || tlsCfg != nil || dsn != "http://analyst@trino.example.com:8080?catalog=hive" {
		t.Fatalf("unexpected Trino DSN: dsn=%q host=%q tls=%v", dsn, host, tlsCfg)
	}

	dsn, host, tlsCfg, err = buildTrinoDSN(store.DatasourceConnection{
		Host: "trino.example.com", SSL: &store.DatasourceSSL{Enabled: true},
	}, false)
	if err != nil || host != "trino.example.com" || tlsCfg == nil || dsn != "https://trino.example.com:8443" {
		t.Fatalf("TLS Trino DSN: dsn=%q host=%q tls=%v err=%v", dsn, host, tlsCfg, err)
	}

	const raw = "https://user@trino.example.com:8443?catalog=hive&schema=default"
	dsn, host, _, err = buildTrinoDSN(store.DatasourceConnection{ConnectionString: raw}, false)
	if err != nil || host != "trino.example.com" || dsn != raw {
		t.Fatalf("raw Trino DSN: dsn=%q host=%q err=%v", dsn, host, err)
	}
	if got := withQueryParam(dsn, "custom_client", "bastion_trino_ds"); !strings.Contains(got, "custom_client=bastion_trino_ds") || !strings.Contains(got, "catalog=hive") {
		t.Fatalf("withQueryParam = %q", got)
	}

	if _, _, _, err := buildTrinoDSN(store.DatasourceConnection{
		ConnectionString: "http://a.example.com:8080,b.example.com:8080?catalog=hive",
	}, false); err == nil {
		t.Fatal("expected multi-host Trino DSN to be rejected")
	}
}

func TestBuildMySQLDSNDefaultPort(t *testing.T) {
	dsn, host, err := buildMySQLDSN(store.DatasourceConnection{Host: "sr.example.com", Database: "analytics", User: "reader"}, "tcp", 9030)
	if err != nil {
		t.Fatalf("StarRocks default port: %v", err)
	}
	if host != "sr.example.com" || !strings.Contains(dsn, "sr.example.com:9030") {
		t.Fatalf("expected StarRocks default port 9030, got host=%q dsn=%q", host, dsn)
	}
	dsn, _, err = buildMySQLDSN(store.DatasourceConnection{ConnectionString: "mysql://reader@sr.example.com/analytics"}, "tcp", 9030)
	if err != nil || !strings.Contains(dsn, "sr.example.com:9030") {
		t.Fatalf("expected StarRocks URL default port 9030, got dsn=%q err=%v", dsn, err)
	}
}

func TestConnectorWriteSupport(t *testing.T) {
	for driver, want := range map[string]bool{
		"postgresql": true, "mysql": true, "sqlite": true,
		"starrocks": false, "clickhouse": false, "trino": false, "sqlserver": false, "oracle": false,
	} {
		if got := supportsWrite(driver); got != want {
			t.Fatalf("supportsWrite(%q) = %v, want %v", driver, got, want)
		}
	}
}

func TestBuildSQLServerDSN(t *testing.T) {
	dsn, host, err := buildSQLServerDSN(store.DatasourceConnection{Host: "sql.example.com", Database: "orders", User: "reader", Password: "secret"})
	if err != nil {
		t.Fatalf("SQL Server host fields: %v", err)
	}
	if host != "sql.example.com" || !strings.HasPrefix(dsn, "sqlserver://reader:secret@sql.example.com:1433") || !strings.Contains(dsn, "database=orders") {
		t.Fatalf("unexpected SQL Server DSN: dsn=%q host=%q", dsn, host)
	}
	dsn, host, err = buildSQLServerDSN(store.DatasourceConnection{ConnectionString: "sqlserver://reader@sql.example.com?database=orders"})
	if err != nil || host != "sql.example.com" || dsn != "sqlserver://reader@sql.example.com?database=orders" {
		t.Fatalf("raw SQL Server DSN: dsn=%q host=%q err=%v", dsn, host, err)
	}
	dsn, _, err = buildSQLServerDSN(store.DatasourceConnection{Host: "sql.example.com", SSL: &store.DatasourceSSL{Enabled: true}})
	if err != nil || !strings.Contains(dsn, "encrypt=true") {
		t.Fatalf("SQL Server TLS DSN: dsn=%q err=%v", dsn, err)
	}
	if _, _, err := buildSQLServerDSN(store.DatasourceConnection{ConnectionString: "sqlserver://a.example.com:1433,b.example.com:1433?database=orders"}); err == nil {
		t.Fatal("expected multi-host SQL Server DSN to be rejected")
	}
}

func TestBuildOracleDSN(t *testing.T) {
	dsn, host, err := buildOracleDSN(store.DatasourceConnection{Host: "ora.example.com", Database: "ORCL", User: "reader", Password: "secret"})
	if err != nil {
		t.Fatalf("Oracle host fields: %v", err)
	}
	if host != "ora.example.com" || !strings.HasPrefix(dsn, "oracle://reader:secret@ora.example.com:1521/ORCL") {
		t.Fatalf("unexpected Oracle DSN: dsn=%q host=%q", dsn, host)
	}
	dsn, host, err = buildOracleDSN(store.DatasourceConnection{ConnectionString: "oracle://reader@ora.example.com/ORCL"})
	if err != nil || host != "ora.example.com" || !strings.Contains(dsn, "ora.example.com:1521/ORCL") {
		t.Fatalf("Oracle DSN without port: dsn=%q host=%q err=%v", dsn, host, err)
	}
	if _, _, err := buildOracleDSN(store.DatasourceConnection{ConnectionString: "oracle://a.example.com:1521,b.example.com:1521/ORCL"}); err == nil {
		t.Fatal("expected multi-host Oracle DSN to be rejected")
	}
}
