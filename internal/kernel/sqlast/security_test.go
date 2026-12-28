package sqlast

import "testing"

func TestSecuritySQLASTAndRewrite(t *testing.T) {
	a, err := NewAnalyzer(64, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}

	rejectedReads := []struct {
		dialect string
		sql     string
	}{
		{"postgresql", "SELECT 1; DROP TABLE users"},
		{"postgresql", "WITH d AS (DELETE FROM orders RETURNING id) SELECT * FROM d"},
		{"postgresql", "SELECT * INTO backup_orders FROM orders"},
		{"postgresql", "SELECT * FROM orders FOR UPDATE"},
		{"postgresql", "SELECT pg_sleep(5)"},
		{"mysql", "SELECT 1; DELETE FROM orders"},
		{"mysql", "SELECT * FROM orders FOR UPDATE"},
		{"sqlite", "SELECT 1; DROP TABLE orders"},
		{"sqlite", "WITH u AS (UPDATE orders SET status='x' RETURNING id) SELECT * FROM u"},
	}
	for _, tc := range rejectedReads {
		if an, err := a.ValidateReadOnly(tc.sql, tc.dialect); err == nil {
			t.Fatalf("expected read-only rejection for %s %q, got %+v", tc.dialect, tc.sql, an)
		}
	}

	// Dollar-quoted strings and nested block comments containing semicolons or :params must not trip stacked/rewrite checks.
	pgSQL := "/* outer /* :ignored */ still comment */ SELECT id, $tag$; :not_a_param$tag$ AS literal FROM orders WHERE id = :order_id AND note <> ':literal';"
	if _, err := a.ValidateReadOnly(pgSQL, "postgresql"); err != nil {
		t.Fatalf("ValidateReadOnly PG dollar-quote + nested comment failed: %v", err)
	}
	drv, bindings, err := RewritePlaceholders(pgSQL, "postgresql")
	if err != nil {
		t.Fatalf("RewritePlaceholders PG: %v", err)
	}
	if len(bindings) != 1 || bindings[0].Name != "order_id" {
		t.Fatalf("expected single binding order_id, got %+v (sql=%s)", bindings, drv)
	}
	clean, err := StripTrailingSemicolon("SELECT 1;   ", "sqlite")
	if err != nil || clean != "SELECT 1" {
		t.Fatalf("StripTrailingSemicolon = (%q, %v), want (%q, nil)", clean, err, "SELECT 1")
	}
	if _, err := a.ValidateSingleWrite("INSERT INTO orders (id) VALUES (:id); DELETE FROM orders", "postgresql"); err == nil {
		t.Fatalf("expected multi-statement write rejection")
	}
}

func TestSecurityReadOnlyDialectFirewalls(t *testing.T) {
	a, err := NewAnalyzer(64, 1)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}

	// Safe decoys: comments and string literals containing dangerous keywords must be allowed.
	allowed := []struct {
		dialect string
		sql     string
	}{
		{"sqlserver", "/* DROP TABLE orders */ SELECT id, 'DROP TABLE orders; DELETE FROM x' AS decoy FROM [dbo].[Orders] WITH (NOLOCK) -- EXEC xp_cmdshell\n WHERE id = :id"},
		{"oracle", "/* FOR UPDATE */ SELECT q'[DROP TABLE orders; DELETE FROM x; :ignored]' AS decoy FROM app.orders WHERE status = :status -- UTL_HTTP.REQUEST('x')"},
		{"trino", "/* INSERT INTO x */ SELECT 'DROP TABLE orders' AS decoy, filter(items, x -> x > :v) FROM hive.sales.orders -- system.runtime.nodes"},
		{"sqlserver", "(SELECT id FROM [dbo].[Orders] WITH (NOLOCK))"},
		{"sqlserver", "SELECT id FROM [dbo].[Orders] (NOLOCK) WHERE (id = :id)"},
		{"oracle", "SELECT id FROM app.orders WHERE status = :s;"},
		{"trino", "SELECT id FROM hive.sales.orders WHERE status = :s;"},
	}
	for _, tc := range allowed {
		an, err := a.ValidateReadOnly(tc.sql, tc.dialect)
		if err != nil || !an.IsReadOnly || !an.IsValid {
			t.Fatalf("expected allowed %s query %q, got an=%+v err=%v", tc.dialect, tc.sql, an, err)
		}
	}

	// Adversarial bypass attempts across SQL Server, Oracle, and Trino.
	rejected := []struct {
		name    string
		dialect string
		sql     string
	}{
		// Multi-statements
		{"sqlserver multi", "sqlserver", "SELECT 1; DROP TABLE dbo.orders"},
		{"oracle multi", "oracle", "SELECT 1 FROM dual; DROP TABLE app.orders"},
		{"trino multi", "trino", "SELECT 1; DELETE FROM orders"},
		{"sqlserver double semi", "sqlserver", "SELECT 1; ;"},
		{"oracle comment before semi", "oracle", "SELECT 1 FROM dual -- safe\n; EXEC evil"},

		// SELECT ... INTO (top-level and subquery)
		{"sqlserver select into", "sqlserver", "SELECT * INTO tmp FROM dbo.orders"},
		{"oracle select into", "oracle", "SELECT id INTO v_id FROM app.orders"},
		{"trino select into subquery", "trino", "SELECT * FROM (SELECT id INTO tmp FROM orders) s"},

		// Locking clauses & SQL Server lock hints
		{"oracle for update", "oracle", "SELECT id FROM app.orders FOR UPDATE"},
		{"oracle for update of", "oracle", "SELECT id FROM app.orders FOR UPDATE OF id"},
		{"oracle for update nowait", "oracle", "SELECT id FROM app.orders FOR UPDATE NOWAIT"},
		{"oracle for update skip locked", "oracle", "SELECT id FROM app.orders FOR UPDATE SKIP LOCKED"},
		{"oracle for update wait", "oracle", "SELECT id FROM app.orders FOR UPDATE WAIT 5"},
		{"trino for update", "trino", "SELECT id FROM orders FOR UPDATE"},
		{"sqlserver updlock", "sqlserver", "SELECT * FROM [dbo].[Orders] WITH (UPDLOCK)"},
		{"sqlserver holdlock", "sqlserver", "SELECT * FROM [dbo].[Orders] WITH (HOLDLOCK)"},
		{"sqlserver xlock", "sqlserver", "SELECT * FROM [dbo].[Orders] WITH (XLOCK)"},
		{"sqlserver tablockx", "sqlserver", "SELECT * FROM [dbo].[Orders] WITH (TABLOCKX)"},
		{"sqlserver rowlock", "sqlserver", "SELECT * FROM [dbo].[Orders] WITH (ROWLOCK)"},
		{"sqlserver paglock", "sqlserver", "SELECT * FROM [dbo].[Orders] WITH (PAGLOCK)"},
		{"sqlserver mixed nolock updlock", "sqlserver", "SELECT * FROM [dbo].[Orders] WITH (NOLOCK, UPDLOCK)"},
		{"sqlserver bare updlock", "sqlserver", "SELECT * FROM [dbo].[Orders] (UPDLOCK)"},
		{"sqlserver bare alias updlock", "sqlserver", "SELECT * FROM [dbo].[Orders] o (HOLDLOCK)"},
		{"sqlserver bare join xlock", "sqlserver", "SELECT * FROM [dbo].[Orders] o JOIN [dbo].[Items] i (XLOCK) ON o.id = i.order_id"},

		// DML / DDL / procedural keywords & nested CTEs
		{"sqlserver nested cte delete", "sqlserver", "WITH outer_c AS (WITH inner_c AS (DELETE FROM dbo.orders) SELECT * FROM inner_c) SELECT * FROM outer_c"},
		{"oracle cte delete", "oracle", "WITH d AS (DELETE FROM app.orders) SELECT * FROM d"},
		{"trino cte insert", "trino", "WITH d AS (INSERT INTO orders VALUES (1)) SELECT * FROM d"},
		{"sqlserver cte main delete", "sqlserver", "WITH c AS (SELECT 1 AS id) DELETE FROM dbo.orders"},
		{"sqlserver exec", "sqlserver", "EXEC sp_executesql N'SELECT 1'"},
		{"sqlserver set", "sqlserver", "SET NOCOUNT ON"},
		{"oracle call", "oracle", "CALL my_proc()"},
		{"oracle merge", "oracle", "MERGE INTO a USING b ON (a.id = b.id)"},
		{"trino grant", "trino", "GRANT SELECT ON orders TO public"},
		{"trino revoke", "trino", "REVOKE SELECT ON orders FROM public"},
		{"sqlserver begin commit", "sqlserver", "BEGIN TRANSACTION"},
		{"oracle rollback", "oracle", "ROLLBACK"},
		{"trino create", "trino", "CREATE TABLE x (id INT)"},
		{"trino truncate", "trino", "TRUNCATE TABLE orders"},
		{"trino union non-select", "trino", "SELECT 1 UNION ALL (DELETE FROM orders)"},

		// Dialect-specific system tables & side-effect functions
		{"sqlserver sys objects", "sqlserver", "SELECT * FROM sys.objects"},
		{"sqlserver sys bare nolock", "sqlserver", "SELECT * FROM [sys].[objects] (NOLOCK)"},
		{"sqlserver 3-part sys objects", "sqlserver", "SELECT * FROM mydb.sys.objects"},
		{"sqlserver 3-part bracket sys", "sqlserver", "SELECT * FROM [mydb].[sys].[dm_exec_sessions]"},
		{"sqlserver sys comma join", "sqlserver", "SELECT * FROM (SELECT 1 AS id) s, sys.objects"},
		{"sqlserver master", "sqlserver", "SELECT * FROM master.dbo.syslogins"},
		{"sqlserver openrowset", "sqlserver", "SELECT * FROM OPENROWSET('SQLNCLI', 'Server=evil;', 'SELECT 1')"},
		{"sqlserver openquery", "sqlserver", "SELECT * FROM OPENQUERY(linked, 'SELECT 1')"},
		{"sqlserver opendatasource", "sqlserver", "SELECT * FROM OPENDATASOURCE('SQLNCLI', 'Data Source=evil').db.dbo.t"},
		{"sqlserver xp_cmdshell", "sqlserver", "SELECT xp_cmdshell('whoami')"},
		{"sqlserver sp_executesql", "sqlserver", "SELECT sp_executesql('SELECT 1')"},
		{"sqlserver sp_oacreate", "sqlserver", "SELECT sp_oacreate('WScript.Shell')"},
		{"oracle sys dual", "oracle", "SELECT * FROM SYS.DUAL"},
		{"oracle system table", "oracle", "SELECT * FROM SYSTEM.HELP"},
		{"oracle v$session", "oracle", "SELECT * FROM V$SESSION"},
		{"oracle gv$sql", "oracle", "SELECT * FROM GV$SQL"},
		{"oracle dba_users", "oracle", "SELECT * FROM DBA_USERS"},
		{"oracle all_users", "oracle", "SELECT * FROM all_users"},
		{"oracle comma join v$session", "oracle", "SELECT * FROM dual, V$SESSION"},
		{"oracle utl_http", "oracle", "SELECT UTL_HTTP.REQUEST('http://169.254.169.254') FROM dual"},
		{"oracle dbms_lock", "oracle", "SELECT SYS.DBMS_LOCK.SLEEP(5) FROM dual"},
		{"trino system runtime nodes", "trino", "SELECT * FROM system.runtime.nodes"},
		{"trino system comma join", "trino", "SELECT * FROM (SELECT 1 AS x) t, system.runtime.nodes"},
		{"trino pg_sleep", "trino", "SELECT pg_sleep(5) FROM orders"},

		// Regression: bypasses found in the 2026-12 open-source readiness review.
		{"sqlserver linked server sys", "sqlserver", "SELECT * FROM srv.mydb.sys.objects"},
		{"sqlserver linked server user table", "sqlserver", "SELECT * FROM [srv].[mydb].[dbo].[orders]"},
		{"sqlserver tablock hint", "sqlserver", "SELECT * FROM dbo.orders WITH (TABLOCK)"},
		{"sqlserver serializable hint", "sqlserver", "SELECT * FROM dbo.orders WITH (SERIALIZABLE)"},
		{"sqlserver repeatableread hint", "sqlserver", "SELECT * FROM dbo.orders o JOIN dbo.items i WITH (REPEATABLEREAD) ON o.id = i.oid"},
		{"oracle dblink", "oracle", "SELECT * FROM orders@remote_db"},
		{"oracle dblink in join", "oracle", "SELECT * FROM dual d JOIN app.orders@remote o ON 1 = 1"},
		{"oracle v_$ view", "oracle", "SELECT * FROM SYS_ALIAS.V_$SESSION"},
		{"oracle cdb view", "oracle", "SELECT * FROM CDB_USERS"},
		{"oracle x$ table", "oracle", "SELECT * FROM X$KSPPI"},
		{"trino passthrough query", "trino", "SELECT * FROM TABLE(postgresql.system.query(query => 'DELETE FROM orders'))"},
		{"trino passthrough unqualified", "trino", "SELECT * FROM TABLE(query(query => 'SELECT 1'))"},
		{"trino catalog system table", "trino", "SELECT * FROM hive.system.partitions"},

		// Unbalanced quotes, comments, parens, brackets, and nested comment smuggling
		{"sqlserver unterminated string", "sqlserver", "SELECT 'abc FROM dbo.orders"},
		{"sqlserver unterminated bracket", "sqlserver", "SELECT * FROM [dbo].[Orders"},
		{"sqlserver unterminated comment", "sqlserver", "/* comment SELECT 1"},
		{"sqlserver nested comment smuggle", "sqlserver", "/* outer /* inner */ still comment */ SELECT 1"},
		{"sqlserver unbalanced paren", "sqlserver", "SELECT (1 + 2 FROM dbo.orders"},
		{"oracle unterminated q-quote", "oracle", "SELECT q'[abc] FROM dual"},
		{"oracle unterminated q-quote eof", "oracle", "SELECT q'[abc"},
		{"oracle unterminated ident quote", "oracle", "SELECT \"abc FROM dual"},
		{"trino unbalanced bracket", "trino", "SELECT ARRAY[1, 2, 3 FROM orders"},
		{"trino unbalanced paren close", "trino", "SELECT 1) FROM orders"},
		{"trino backtick rejected", "trino", "SELECT * FROM `orders`"},
	}
	for _, tc := range rejected {
		t.Run(tc.name, func(t *testing.T) {
			an, err := a.ValidateReadOnly(tc.sql, tc.dialect)
			if err == nil {
				t.Fatalf("expected rejection for %s (%s): %q, got %+v", tc.name, tc.dialect, tc.sql, an)
			}
			if an.IsReadOnly {
				t.Fatalf("rejected query must not report IsReadOnly=true: %+v", an)
			}
		})
	}

	// Ensure ValidateSingleWrite also fails closed on SQL Server, Oracle, and Trino.
	for _, tc := range []struct {
		dialect string
		sql     string
	}{
		{"sqlserver", "INSERT INTO dbo.orders (id) VALUES (:id)"},
		{"oracle", "UPDATE app.orders SET status = :s"},
		{"trino", "DELETE FROM hive.sales.orders"},
	} {
		if _, err := a.ValidateSingleWrite(tc.sql, tc.dialect); err == nil {
			t.Fatalf("expected ValidateSingleWrite to fail closed for %s: %s", tc.dialect, tc.sql)
		}
	}

	// Ensure StripTrailingSemicolon respects SQL Server ]] escapes and Oracle q-quotes.
	if clean, err := StripTrailingSemicolon("SELECT [a]];b] FROM [dbo].[Orders];  ", "sqlserver"); err != nil || clean != "SELECT [a]];b] FROM [dbo].[Orders]" {
		t.Fatalf("StripTrailingSemicolon sqlserver = (%q, %v)", clean, err)
	}
	if clean, err := StripTrailingSemicolon("SELECT q'[a;b]' FROM dual;  ", "oracle"); err != nil || clean != "SELECT q'[a;b]' FROM dual" {
		t.Fatalf("StripTrailingSemicolon oracle = (%q, %v)", clean, err)
	}
}
