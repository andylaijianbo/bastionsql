package sqlast

import "testing"

func TestBoundRowLimitSQLServer(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"plain select gets TOP", "SELECT id FROM dbo.t", "SELECT TOP (11) id FROM dbo.t"},
		{"unnamed expression stays valid", "SELECT COUNT(*) FROM dbo.t", "SELECT TOP (11) COUNT(*) FROM dbo.t"},
		{"distinct", "SELECT DISTINCT a FROM dbo.t", "SELECT DISTINCT TOP (11) a FROM dbo.t"},
		{"all", "select all a from dbo.t", "select all TOP (11) a from dbo.t"},
		{"order by", "SELECT id FROM dbo.t ORDER BY id ASC", "SELECT id FROM dbo.t ORDER BY id ASC\nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY"},
		{"order by with trailing line comment", "SELECT id FROM dbo.t ORDER BY id -- newest", "SELECT id FROM dbo.t ORDER BY id -- newest\nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY"},
		{"order by with trailing block comment", "SELECT id FROM dbo.t ORDER BY id /* c */", "SELECT id FROM dbo.t ORDER BY id /* c */\nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY"},
		{"order by placeholders untouched", "SELECT id FROM dbo.t WHERE a = ? AND b = ? ORDER BY id", "SELECT id FROM dbo.t WHERE a = ? AND b = ? ORDER BY id\nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY"},
		{"window order by is not top level", "SELECT ROW_NUMBER() OVER (ORDER BY id) AS rn FROM dbo.t", "SELECT TOP (11) ROW_NUMBER() OVER (ORDER BY id) AS rn FROM dbo.t"},
		{"cte", "WITH c AS (SELECT id FROM dbo.t) SELECT id FROM c", "WITH c AS (SELECT id FROM dbo.t) SELECT TOP (11) id FROM c"},
		{"cte with order by", "WITH c AS (SELECT TOP 5 id FROM dbo.t ORDER BY id) SELECT id FROM c ORDER BY id DESC", "WITH c AS (SELECT TOP 5 id FROM dbo.t ORDER BY id) SELECT id FROM c ORDER BY id DESC\nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY"},
		{"recursive cte with union", "WITH r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r", "WITH r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT TOP (11) n FROM r"},
		// Set operations and parenthesized queries without ORDER BY have no top
		// level to bound, and a derived table fails on unnamed or duplicate
		// columns (Msg 8155/8156), so they stay unchanged and collectSQLRows
		// caps the rows client-side.
		{"cte main union without order by", "WITH c AS (SELECT 1 AS n) SELECT n FROM c UNION SELECT 2", "WITH c AS (SELECT 1 AS n) SELECT n FROM c UNION SELECT 2"},
		{"union without order by", "SELECT a FROM dbo.t UNION ALL SELECT b FROM dbo.u", "SELECT a FROM dbo.t UNION ALL SELECT b FROM dbo.u"},
		{"union of unnamed columns", "SELECT COUNT(*) FROM dbo.t UNION ALL SELECT COUNT(*) FROM dbo.u", "SELECT COUNT(*) FROM dbo.t UNION ALL SELECT COUNT(*) FROM dbo.u"},
		{"union of duplicate column names", "SELECT a, a FROM dbo.t UNION SELECT b, b FROM dbo.u", "SELECT a, a FROM dbo.t UNION SELECT b, b FROM dbo.u"},
		{"union with order by", "SELECT a FROM dbo.t UNION SELECT b FROM dbo.u ORDER BY a", "SELECT a FROM dbo.t UNION SELECT b FROM dbo.u ORDER BY a\nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY"},
		{"parenthesized query", "(SELECT 1 AS a)", "(SELECT 1 AS a)"},
		{"existing top tightened", "SELECT TOP (500) id FROM dbo.t", "SELECT TOP (11) id FROM dbo.t"},
		{"existing bare top tightened", "SELECT TOP 500 id FROM dbo.t ORDER BY id", "SELECT TOP 11 id FROM dbo.t ORDER BY id"},
		{"smaller top kept", "SELECT TOP (3) id FROM dbo.t ORDER BY id", "SELECT TOP (3) id FROM dbo.t ORDER BY id"},
		{"top percent kept", "SELECT TOP 5 PERCENT id FROM dbo.t ORDER BY id", "SELECT TOP 5 PERCENT id FROM dbo.t ORDER BY id"},
		{"top with ties kept", "SELECT TOP (50) WITH TIES id FROM dbo.t ORDER BY id", "SELECT TOP (50) WITH TIES id FROM dbo.t ORDER BY id"},
		{"top placeholder kept", "SELECT TOP (?) id FROM dbo.t", "SELECT TOP (?) id FROM dbo.t"},
		{"offset fetch tightened", "SELECT id FROM dbo.t ORDER BY id OFFSET 10 ROWS FETCH NEXT 100 ROWS ONLY", "SELECT id FROM dbo.t ORDER BY id OFFSET 10 ROWS FETCH NEXT 11 ROWS ONLY"},
		{"offset without fetch kept", "SELECT id FROM dbo.t ORDER BY id OFFSET 10 ROWS", "SELECT id FROM dbo.t ORDER BY id OFFSET 10 ROWS"},
		{"order by before option", "SELECT id FROM dbo.t ORDER BY id OPTION (RECOMPILE)", "SELECT id FROM dbo.t ORDER BY id \nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY\nOPTION (RECOMPILE)"},
		{"order by before for json", "SELECT id FROM dbo.t ORDER BY id FOR JSON PATH", "SELECT id FROM dbo.t ORDER BY id \nOFFSET 0 ROWS FETCH NEXT 11 ROWS ONLY\nFOR JSON PATH"},
		{"for xml without order by kept", "SELECT id FROM dbo.t FOR XML PATH", "SELECT id FROM dbo.t FOR XML PATH"},
		{"literals and identifiers with keywords", "SELECT 'ORDER BY x' AS [order by], \"top\" FROM dbo.t -- ORDER BY", "SELECT TOP (11) 'ORDER BY x' AS [order by], \"top\" FROM dbo.t -- ORDER BY"},
		{"subquery order by is not top level", "SELECT id FROM (SELECT TOP 5 id FROM dbo.t ORDER BY id) AS s", "SELECT TOP (11) id FROM (SELECT TOP 5 id FROM dbo.t ORDER BY id) AS s"},
		{"leading comment", "-- report\nSELECT id FROM dbo.t", "-- report\nSELECT TOP (11) id FROM dbo.t"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := BoundRowLimit(tc.in, "sqlserver", 11)
			if err != nil {
				t.Fatalf("BoundRowLimit: %v", err)
			}
			if got != tc.want {
				t.Fatalf("BoundRowLimit(%q)\n got: %q\nwant: %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestBoundRowLimitTrino(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"plain", "SELECT id FROM t", "SELECT id FROM t\nLIMIT 11"},
		{"order by kept on top", "SELECT id FROM t ORDER BY id", "SELECT id FROM t ORDER BY id\nLIMIT 11"},
		{"trailing line comment", "SELECT id FROM t ORDER BY id -- c", "SELECT id FROM t ORDER BY id -- c\nLIMIT 11"},
		{"cte", "WITH c AS (SELECT id FROM t ORDER BY id LIMIT 3) SELECT id FROM c ORDER BY id DESC", "WITH c AS (SELECT id FROM t ORDER BY id LIMIT 3) SELECT id FROM c ORDER BY id DESC\nLIMIT 11"},
		{"union with order by", "SELECT a FROM t UNION ALL SELECT b FROM u ORDER BY 1", "SELECT a FROM t UNION ALL SELECT b FROM u ORDER BY 1\nLIMIT 11"},
		{"existing limit tightened", "SELECT id FROM t ORDER BY id LIMIT 500", "SELECT id FROM t ORDER BY id LIMIT 11"},
		{"smaller limit kept", "SELECT id FROM t LIMIT 5", "SELECT id FROM t LIMIT 5"},
		{"limit all replaced", "SELECT id FROM t LIMIT ALL", "SELECT id FROM t LIMIT 11"},
		{"limit placeholder kept", "SELECT id FROM t LIMIT ?", "SELECT id FROM t LIMIT ?"},
		{"offset then limit appended", "SELECT id FROM t ORDER BY id OFFSET 5", "SELECT id FROM t ORDER BY id OFFSET 5\nLIMIT 11"},
		{"offset limit tightened", "SELECT id FROM t ORDER BY id OFFSET 5 LIMIT 100", "SELECT id FROM t ORDER BY id OFFSET 5 LIMIT 11"},
		{"fetch first tightened", "SELECT id FROM t ORDER BY id FETCH FIRST 100 ROWS ONLY", "SELECT id FROM t ORDER BY id FETCH FIRST 11 ROWS ONLY"},
		{"fetch with ties kept", "SELECT id FROM t ORDER BY id FETCH FIRST 100 ROWS WITH TIES", "SELECT id FROM t ORDER BY id FETCH FIRST 100 ROWS WITH TIES"},
		{"fetch first row kept", "SELECT id FROM t ORDER BY id FETCH FIRST ROW ONLY", "SELECT id FROM t ORDER BY id FETCH FIRST ROW ONLY"},
		{"subquery limit is not top level", "SELECT id FROM (SELECT id FROM t LIMIT 500) s", "SELECT id FROM (SELECT id FROM t LIMIT 500) s\nLIMIT 11"},
		{"literal with LIMIT keyword", "SELECT 'LIMIT 1' AS s, \"limit\" FROM t", "SELECT 'LIMIT 1' AS s, \"limit\" FROM t\nLIMIT 11"},
		{"placeholders untouched", "SELECT id FROM t WHERE a = ? ORDER BY id", "SELECT id FROM t WHERE a = ? ORDER BY id\nLIMIT 11"},
		// limit and fetch are non-reserved in Trino. Only the clause that ends
		// the statement is a row limit.
		{"qualified column named fetch", "SELECT t.fetch, 100 FROM jobs t", "SELECT t.fetch, 100 FROM jobs t\nLIMIT 11"},
		{"column named fetch in where", "SELECT id FROM jobs WHERE fetch = 500", "SELECT id FROM jobs WHERE fetch = 500\nLIMIT 11"},
		{"column named limit before real limit", "SELECT id, limit FROM quotas WHERE limit = 100 ORDER BY id LIMIT 1000", "SELECT id, limit FROM quotas WHERE limit = 100 ORDER BY id LIMIT 11"},
		{"column named limit without limit clause", "SELECT id, limit FROM quotas WHERE limit = 100", "SELECT id, limit FROM quotas WHERE limit = 100\nLIMIT 11"},
		{"order by column named limit", "SELECT id FROM quotas ORDER BY limit", "SELECT id FROM quotas ORDER BY limit\nLIMIT 11"},
		{"order by qualified limit then number literal", "SELECT q.limit FROM quotas q ORDER BY q.limit", "SELECT q.limit FROM quotas q ORDER BY q.limit\nLIMIT 11"},
		{"fetch next tightened", "SELECT id FROM t ORDER BY id FETCH NEXT 100 ROWS ONLY", "SELECT id FROM t ORDER BY id FETCH NEXT 11 ROWS ONLY"},
		{"fetch placeholder kept", "SELECT id FROM t ORDER BY id FETCH NEXT ? ROWS ONLY", "SELECT id FROM t ORDER BY id FETCH NEXT ? ROWS ONLY"},
		{"fetch with ties and small count kept", "SELECT id FROM t ORDER BY id FETCH FIRST 5 ROWS WITH TIES", "SELECT id FROM t ORDER BY id FETCH FIRST 5 ROWS WITH TIES"},
		{"column named fetch with real fetch", "SELECT fetch FROM jobs ORDER BY fetch FETCH FIRST 100 ROWS ONLY", "SELECT fetch FROM jobs ORDER BY fetch FETCH FIRST 11 ROWS ONLY"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := BoundRowLimit(tc.in, "trino", 11)
			if err != nil {
				t.Fatalf("BoundRowLimit: %v", err)
			}
			if got != tc.want {
				t.Fatalf("BoundRowLimit(%q)\n got: %q\nwant: %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestBoundRowLimitFailsClosed(t *testing.T) {
	for _, tc := range []struct{ dialect, sql string }{
		{"sqlserver", "SELECT 1; DELETE FROM dbo.t"},
		{"sqlserver", "SELECT 1;"},
		{"sqlserver", "DELETE FROM dbo.t"},
		{"sqlserver", "EXEC sp_who"},
		{"sqlserver", "SELECT 1 AS a /* /* */ ' */ AS a) x; DELETE FROM t; SELECT * FROM (SELECT 1 AS b --'"},
		{"sqlserver", "SELECT 'unterminated"},
		{"sqlserver", "WITH c AS (DELETE FROM t) SELECT 1"},
		{"trino", "SELECT 1; DROP TABLE t"},
		{"trino", "INSERT INTO t VALUES (1)"},
		{"trino", "SELECT (1"},
		{"oracle", "SELECT 1 FROM dual"},
		{"postgresql", "SELECT 1"},
		{"mysql", "SELECT 1; SELECT 2"},
		{"mysql", "DELETE FROM t"},
		{"clickhouse", "SELECT 1; SELECT 2"},
	} {
		if got, err := BoundRowLimit(tc.sql, tc.dialect, 11); err == nil {
			t.Errorf("BoundRowLimit(%s, %q) = %q, want error", tc.dialect, tc.sql, got)
		}
	}
	if _, err := BoundRowLimit("SELECT 1", "trino", 0); err == nil {
		t.Error("non-positive limit accepted")
	}
}

func TestBoundRowLimitMySQLAndClickHouse(t *testing.T) {
	cases := []struct{ name, dialect, in, want string }{
		{"mysql plain", "mysql", "SELECT id FROM t", "SELECT id FROM t\nLIMIT 11"},
		{"mysql order by stays on top", "mysql", "SELECT * FROM (\nSELECT id FROM t\n) AS bastion_ks WHERE (`id` > ?) ORDER BY `id` ASC", "SELECT * FROM (\nSELECT id FROM t\n) AS bastion_ks WHERE (`id` > ?) ORDER BY `id` ASC\nLIMIT 11"},
		{"mysql union", "mysql", "SELECT a FROM t UNION ALL SELECT b FROM u ORDER BY 1", "SELECT a FROM t UNION ALL SELECT b FROM u ORDER BY 1\nLIMIT 11"},
		{"mysql cte", "mysql", "WITH c AS (SELECT id FROM t) SELECT id FROM c ORDER BY id", "WITH c AS (SELECT id FROM t) SELECT id FROM c ORDER BY id\nLIMIT 11"},
		{"mysql trailing hash comment", "mysql", "SELECT id FROM t ORDER BY id # newest", "SELECT id FROM t ORDER BY id # newest\nLIMIT 11"},
		{"mysql subquery limit is not top level", "mysql", "SELECT id FROM (SELECT id FROM t LIMIT 500) s", "SELECT id FROM (SELECT id FROM t LIMIT 500) s\nLIMIT 11"},
		{"mysql existing limit keeps derived bound", "mysql", "SELECT id FROM t ORDER BY id LIMIT ?", "SELECT * FROM (\nSELECT id FROM t ORDER BY id LIMIT ?\n) AS bastion_bounded LIMIT 11"},
		{"mysql parenthesized keeps derived bound", "mysql", "(SELECT id FROM t)", "SELECT * FROM (\n(SELECT id FROM t)\n) AS bastion_bounded LIMIT 11"},
		{"starrocks-only syntax keeps derived bound", "starrocks", "SELECT id FROM t [_SYNC_MV_] ORDER BY id", "SELECT * FROM (\nSELECT id FROM t [_SYNC_MV_] ORDER BY id\n) AS bastion_bounded LIMIT 11"},
		{"clickhouse plain", "clickhouse", "SELECT id FROM t ORDER BY id", "SELECT id FROM t ORDER BY id\nLIMIT 11"},
		{"clickhouse limit by", "clickhouse", "SELECT id FROM t ORDER BY id LIMIT 1 BY id", "SELECT id FROM t ORDER BY id LIMIT 1 BY id\nLIMIT 11"},
		{"clickhouse existing limit", "clickhouse", "SELECT id FROM t ORDER BY id LIMIT 500", "SELECT * FROM (\nSELECT id FROM t ORDER BY id LIMIT 500\n) AS bastion_bounded LIMIT 11"},
		{"clickhouse union", "clickhouse", "SELECT 1 AS a UNION ALL SELECT 2 AS a", "SELECT * FROM (\nSELECT 1 AS a UNION ALL SELECT 2 AS a\n) AS bastion_bounded LIMIT 11"},
		{"clickhouse settings", "clickhouse", "SELECT id FROM t SETTINGS max_threads = 1", "SELECT * FROM (\nSELECT id FROM t SETTINGS max_threads = 1\n) AS bastion_bounded LIMIT 11"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := BoundRowLimit(tc.in, tc.dialect, 11)
			if err != nil {
				t.Fatalf("BoundRowLimit: %v", err)
			}
			if got != tc.want {
				t.Fatalf("BoundRowLimit(%q)\n got: %q\nwant: %q", tc.in, got, tc.want)
			}
		})
	}
}
