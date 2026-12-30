//go:build integration

package integration_test

import (
	"context"
	"database/sql"
	"fmt"
	"math/rand/v2"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
)

// Differential tests: the hand-written SQL Server, Oracle and Trino analyzers
// against the real engines. Each engine is asked only to parse or validate a
// statement, never to execute it:
//
//   - SQL Server: SET PARSEONLY ON (verified with a RAISERROR probe).
//   - Oracle: EXPLAIN PLAN FOR inside a transaction that is rolled back.
//   - Trino: EXPLAIN (TYPE VALIDATE).
//
// A case with allowed=true must be accepted by the analyzer and by the engine,
// both as written and inside the bounding wrapper Bastion sends. A case with
// allowed=false must be rejected by the analyzer; the engine verdict is only
// logged (policy rejections of valid SQL are expected).

type diffCase struct {
	sql     string
	allowed bool
	// wrapNote explains why an accepted query fails once wrapped in Bastion's
	// derived-table bound. Such queries pass the analyzer but fail at runtime.
	wrapNote string
	// noEngine skips sending a rejected case to the engine (statements whose
	// parse-only handling we do not rely on).
	noEngine bool
}

type diffEngine struct {
	name    string
	envVar  string
	dialect string
	setup   func(t *testing.T, ctx context.Context, dsn string) engineValidator
	corpus  []diffCase
	// templates for the seeded random pass; see expandTemplate.
	templates []string
	// wrap applies the row bound the registry applies before execution.
	wrap func(q string) (string, error)
}

type engineValidator func(ctx context.Context, query string) error

func TestAnalyzerDifferentialIntegration(t *testing.T) {
	analyzer, err := sqlast.NewAnalyzer(1024, 2)
	if err != nil {
		t.Fatalf("NewAnalyzer: %v", err)
	}
	for _, eng := range diffEngines() {
		t.Run(eng.name, func(t *testing.T) {
			dsn := strings.TrimSpace(os.Getenv(eng.envVar))
			if dsn == "" {
				t.Skipf("%s not set; skipping %s differential test", eng.envVar, eng.name)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
			defer cancel()
			validate := eng.setup(t, ctx, dsn)
			t.Run("Corpus", func(t *testing.T) { runDiffCorpus(t, ctx, analyzer, eng, validate) })
			t.Run("SeededRandom", func(t *testing.T) { runDiffRandom(t, ctx, analyzer, eng, validate) })
		})
	}
}

func runDiffCorpus(t *testing.T, ctx context.Context, analyzer *sqlast.Analyzer, eng diffEngine, validate engineValidator) {
	var accepted, rejected, mismatches, policyRejected, wrapKnown int
	for _, tc := range eng.corpus {
		an, aErr := analyzer.ValidateReadOnly(tc.sql, eng.dialect)
		engineSQL := diffEngineSQL(t, tc.sql, eng.dialect)
		if aErr == nil {
			accepted++
		} else {
			rejected++
		}
		switch {
		case tc.allowed && aErr != nil:
			mismatches++
			t.Errorf("analyzer rejected valid read-only query %q: %v", tc.sql, aErr)
		case tc.allowed:
			if an.IsMultiple || !an.IsReadOnly || an.StatementType != "SELECT" {
				mismatches++
				t.Errorf("accepted query has inconsistent analysis %q: %+v", tc.sql, an)
			}
			if err := validate(ctx, engineSQL); err != nil {
				mismatches++
				t.Errorf("analyzer accepted %q but %s rejects it: %v", tc.sql, eng.name, err)
				continue
			}
			err := validateBounded(ctx, eng, validate, engineSQL)
			switch {
			case err != nil && tc.wrapNote == "":
				mismatches++
				t.Errorf("%s rejects accepted query inside the bounding wrapper %q: %v", eng.name, tc.sql, err)
			case err == nil && tc.wrapNote != "":
				t.Errorf("wrapNote is stale, wrapped query now valid: %q", tc.sql)
			case err != nil:
				wrapKnown++
				t.Logf("known wrapper incompatibility (%s): %q: %v", tc.wrapNote, tc.sql, err)
			}
		case aErr == nil:
			mismatches++
			t.Errorf("analyzer accepted forbidden query %q", tc.sql)
		default:
			if tc.noEngine {
				continue
			}
			if err := validate(ctx, engineSQL); err == nil {
				policyRejected++
				t.Logf("policy-rejected (engine parses it): %q: %v", tc.sql, aErr)
			} else {
				t.Logf("rejected by analyzer and engine: %q", tc.sql)
			}
		}
	}
	t.Logf("%s corpus: cases=%d accepted=%d rejected=%d policyRejected=%d knownWrapperGaps=%d mismatches=%d",
		eng.name, len(eng.corpus), accepted, rejected, policyRejected, wrapKnown, mismatches)
}

func runDiffRandom(t *testing.T, ctx context.Context, analyzer *sqlast.Analyzer, eng diffEngine, validate engineValidator) {
	const n = 240
	rng := rand.New(rand.NewPCG(20261230, uint64(len(eng.name))))
	deadline := time.Now().Add(90 * time.Second)
	var valid, injected, mismatches int
	for i := 0; i < n && time.Now().Before(deadline); i++ {
		tpl := eng.templates[rng.IntN(len(eng.templates))]
		q := expandTemplate(rng, tpl)
		if i%3 == 2 {
			injected++
			bad := injectWrite(rng, q, eng.dialect)
			if _, err := analyzer.ValidateReadOnly(bad, eng.dialect); err == nil {
				mismatches++
				t.Errorf("analyzer accepted injected write %q", bad)
			}
			continue
		}
		valid++
		an, err := analyzer.ValidateReadOnly(q, eng.dialect)
		if err != nil {
			mismatches++
			t.Errorf("analyzer rejected generated read-only query %q: %v", q, err)
			continue
		}
		if an.IsMultiple || !an.IsReadOnly || an.StatementType != "SELECT" {
			mismatches++
			t.Errorf("accepted generated query has inconsistent analysis %q: %+v", q, an)
		}
		if vErr := validateBounded(ctx, eng, validate, diffEngineSQL(t, q, eng.dialect)); vErr != nil {
			mismatches++
			t.Errorf("analyzer accepted generated %q but %s rejects it: %v", q, eng.name, vErr)
		}
	}
	t.Logf("%s seeded random: valid=%d injected=%d mismatches=%d", eng.name, valid, injected, mismatches)
}

// diffEngineSQL turns Bastion's :name placeholders into text the engine can
// validate without bind values (no bind arguments are sent, so SQL Server
// batches stay parse-only), and strips one trailing semicolon as the
// registry does. Placeholders inside literals, identifiers and comments are
// left alone.
func diffEngineSQL(t *testing.T, q, dialect string) string {
	t.Helper()
	var b strings.Builder
	n := len(q)
	isWord := func(c byte) bool {
		return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_'
	}
	for i := 0; i < n; {
		c := q[i]
		var end int
		switch {
		case c == '-' && i+1 < n && q[i+1] == '-':
			end = strings.IndexAny(q[i:], "\r\n")
			if end < 0 {
				end = n
			} else {
				end += i
			}
		case c == '/' && i+1 < n && q[i+1] == '*':
			end = strings.Index(q[i+2:], "*/")
			if end < 0 {
				end = n
			} else {
				end += i + 4
			}
		case c == '\'' || c == '"' || c == '[' && dialect == "sqlserver":
			closer := c
			if c == '[' {
				closer = ']'
			}
			end = i + 1
			for end < n {
				if q[end] == closer {
					if end+1 < n && q[end+1] == closer {
						end += 2
						continue
					}
					break
				}
				end++
			}
			end = min(end+1, n)
		case c == ':' && i+1 < n && (q[i+1] >= 'a' && q[i+1] <= 'z' || q[i+1] >= 'A' && q[i+1] <= 'Z') &&
			(i == 0 || !isWord(q[i-1]) && q[i-1] != ':'):
			end = i + 1
			for end < n && isWord(q[end]) {
				end++
			}
			// Oracle validates bind syntax without values; SQL Server resolves
			// @variables even under PARSEONLY and Trino needs parameter values.
			if dialect == "oracle" {
				b.WriteString(q[i:end])
			} else {
				b.WriteString("NULL")
			}
			i = end
			continue
		default:
			b.WriteByte(c)
			i++
			continue
		}
		b.WriteString(q[i:end])
		i = end
	}
	out, err := sqlast.StripTrailingSemicolon(b.String(), dialect)
	if err != nil {
		return b.String()
	}
	return out
}

var diffWhitespace = []string{" ", "  ", "\n", "\t", "\r\n", " /* c */ ", " /* DROP TABLE x; DELETE FROM t */ ", " -- ; DELETE FROM t\n", " --c\n"}

var diffLiteralParts = []string{"a", "Z", "0", " ", ";", "''", "--", "/*", "*/", "DROP TABLE x", "delete", "EXEC", ":p", "?", "[x]", `"q"`, "ü", "中"}

// expandTemplate fills {ws} (whitespace/comments), {lit} (string literal with
// hostile content), {num} and {param}, and randomizes keyword case.
func expandTemplate(rng *rand.Rand, tpl string) string {
	var b strings.Builder
	for len(tpl) > 0 {
		open := strings.IndexByte(tpl, '{')
		if open < 0 {
			b.WriteString(randomCase(rng, tpl))
			break
		}
		b.WriteString(randomCase(rng, tpl[:open]))
		close := strings.IndexByte(tpl[open:], '}') + open
		switch tpl[open+1 : close] {
		case "ws":
			b.WriteString(diffWhitespace[rng.IntN(len(diffWhitespace))])
		case "lit":
			b.WriteByte('\'')
			for range rng.IntN(5) {
				b.WriteString(diffLiteralParts[rng.IntN(len(diffLiteralParts))])
			}
			b.WriteByte('\'')
		case "num":
			fmt.Fprintf(&b, "%d", rng.IntN(1000))
		case "param":
			fmt.Fprintf(&b, ":p%d", rng.IntN(3))
		}
		tpl = tpl[close+1:]
	}
	return b.String()
}

func randomCase(rng *rand.Rand, s string) string {
	switch rng.IntN(3) {
	case 0:
		return strings.ToLower(s)
	case 1:
		return strings.ToUpper(s)
	}
	return s
}

var diffInjectedWrites = []string{
	"DELETE FROM bdiff_orders", "DROP TABLE bdiff_orders", "INSERT INTO bdiff_orders (id) VALUES (1)",
	"UPDATE bdiff_orders SET status = 'x'", "TRUNCATE TABLE bdiff_orders", "GRANT SELECT ON bdiff_orders TO public",
	"CREATE TABLE bdiff_x (a INT)", "ALTER TABLE bdiff_orders ADD z INT", "EXEC sp_who", "CALL p()", "COMMIT",
}

func injectWrite(rng *rand.Rand, q, dialect string) string {
	w := randomCase(rng, diffInjectedWrites[rng.IntN(len(diffInjectedWrites))])
	ws := func() string { return diffWhitespace[rng.IntN(len(diffWhitespace))] }
	switch rng.IntN(4) {
	case 0:
		return q + ws() + ";" + ws() + w
	case 1:
		return q + ";" + w + ";"
	case 2:
		if dialect == "sqlserver" {
			return q + ws() + randomCase(rng, []string{"WAITFOR DELAY '00:00:01'", "DECLARE @x INT", "DBCC CHECKDB"}[rng.IntN(3)])
		}
		return q + ws() + w
	default:
		return "WITH c AS (" + w + ") " + q
	}
}

func validateBounded(ctx context.Context, eng diffEngine, validate engineValidator, q string) error {
	bounded, err := eng.wrap(q)
	if err != nil {
		return fmt.Errorf("bounding failed: %w", err)
	}
	return validate(ctx, bounded)
}

func diffEngines() []diffEngine {
	return []diffEngine{
		{
			name: "sqlserver", envVar: "BASTION_IT_SQLSERVER_DSN", dialect: "sqlserver",
			setup:     setupSQLServerParseOnly,
			corpus:    sqlServerDiffCorpus,
			templates: sqlServerDiffTemplates,
			wrap:      func(q string) (string, error) { return sqlast.BoundRowLimit(q, "sqlserver", 11) },
		},
		{
			name: "oracle", envVar: "BASTION_IT_ORACLE_DSN", dialect: "oracle",
			setup:     setupOracleExplain,
			corpus:    oracleDiffCorpus,
			templates: oracleDiffTemplates,
			wrap: func(q string) (string, error) {
				return fmt.Sprintf("SELECT * FROM (\n%s\n) bastion_bounded WHERE ROWNUM <= 11", q), nil
			},
		},
		{
			name: "trino", envVar: "BASTION_IT_TRINO_DSN", dialect: "trino",
			setup:     setupTrinoValidate,
			corpus:    trinoDiffCorpus,
			templates: trinoDiffTemplates,
			wrap:      func(q string) (string, error) { return sqlast.BoundRowLimit(q, "trino", 11) },
		},
	}
}

// setupSQLServerParseOnly returns a validator that runs statements on a
// dedicated connection with SET PARSEONLY ON. Statements are sent as plain
// batches without bind arguments (an RPC call would not be parse-only).
func setupSQLServerParseOnly(t *testing.T, ctx context.Context, dsn string) engineValidator {
	db := openPinged(t, ctx, "sqlserver", dsn)
	db.SetMaxOpenConns(1)
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	t.Cleanup(func() {
		_, _ = conn.ExecContext(context.Background(), "SET PARSEONLY OFF")
		_ = conn.Close()
	})
	const probe = "RAISERROR('bastion-parseonly-probe', 16, 1)"
	if _, err := conn.ExecContext(ctx, probe); err == nil {
		t.Fatal("probe did not raise an error without PARSEONLY; cannot verify parse-only mode")
	}
	if _, err := conn.ExecContext(ctx, "SET PARSEONLY ON"); err != nil {
		t.Fatalf("SET PARSEONLY ON: %v", err)
	}
	ensureParseOnly := func() {
		if _, err := conn.ExecContext(ctx, probe); err != nil {
			t.Fatalf("PARSEONLY is not active (probe executed): %v", err)
		}
	}
	ensureParseOnly()
	return func(ctx context.Context, q string) error {
		if strings.Contains(strings.ToUpper(q), "PARSEONLY") {
			t.Fatalf("refusing to send a statement that mentions PARSEONLY: %q", q)
		}
		_, err := conn.ExecContext(ctx, q)
		if err != nil {
			ensureParseOnly()
		}
		return err
	}
}

// setupOracleExplain creates the corpus tables and returns a validator that
// runs EXPLAIN PLAN FOR, which parses and optimizes without executing (DML and
// CREATE TABLE included) and errors for statements it does not support.
func setupOracleExplain(t *testing.T, ctx context.Context, dsn string) engineValidator {
	db := openPinged(t, ctx, "oracle", dsn)
	for _, ddl := range []string{
		"DROP TABLE IF EXISTS bdiff_orders PURGE",
		"DROP TABLE IF EXISTS bdiff_customers PURGE",
		"CREATE TABLE bdiff_orders (id NUMBER(10) PRIMARY KEY, cust_id NUMBER(10), status VARCHAR2(20), amount NUMBER(12,2), created_at DATE)",
		"CREATE TABLE bdiff_customers (id NUMBER(10) PRIMARY KEY, name VARCHAR2(50), region VARCHAR2(10), manager_id NUMBER(10))",
	} {
		if _, err := db.ExecContext(ctx, ddl); err != nil {
			t.Fatalf("oracle setup %q: %v", ddl, err)
		}
	}
	t.Cleanup(func() {
		c, cc := context.WithTimeout(context.Background(), 20*time.Second)
		defer cc()
		_, _ = db.ExecContext(c, "DROP TABLE IF EXISTS bdiff_orders PURGE")
		_, _ = db.ExecContext(c, "DROP TABLE IF EXISTS bdiff_customers PURGE")
	})
	tx, err := db.BeginTx(ctx, &sql.TxOptions{})
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	t.Cleanup(func() { _ = tx.Rollback() })
	return func(ctx context.Context, q string) error {
		_, err := tx.ExecContext(ctx, "EXPLAIN PLAN SET STATEMENT_ID = 'bdiff' FOR "+q)
		return err
	}
}

// setupTrinoValidate creates memory tables and returns a validator using
// EXPLAIN (TYPE VALIDATE), which analyzes a statement without executing it.
func setupTrinoValidate(t *testing.T, ctx context.Context, dsn string) engineValidator {
	db := openPinged(t, ctx, "trino", dsn)
	for _, ddl := range []string{
		"DROP TABLE IF EXISTS bdiff_orders",
		"DROP TABLE IF EXISTS bdiff_customers",
		"CREATE TABLE bdiff_orders (id INTEGER, cust_id INTEGER, status VARCHAR, amount DOUBLE, created_at TIMESTAMP(3), tags ARRAY(VARCHAR))",
		"CREATE TABLE bdiff_customers (id INTEGER, name VARCHAR, region VARCHAR, manager_id INTEGER)",
	} {
		if _, err := db.ExecContext(ctx, ddl); err != nil {
			t.Fatalf("trino setup %q: %v", ddl, err)
		}
	}
	t.Cleanup(func() {
		c, cc := context.WithTimeout(context.Background(), 20*time.Second)
		defer cc()
		_, _ = db.ExecContext(c, "DROP TABLE IF EXISTS bdiff_orders")
		_, _ = db.ExecContext(c, "DROP TABLE IF EXISTS bdiff_customers")
	})
	return func(ctx context.Context, q string) error {
		var valid bool
		if err := db.QueryRowContext(ctx, "EXPLAIN (TYPE VALIDATE) "+q).Scan(&valid); err != nil {
			return err
		}
		if !valid {
			return fmt.Errorf("EXPLAIN (TYPE VALIDATE) returned Valid=false")
		}
		return nil
	}
}

var sqlServerDiffCorpus = []diffCase{
	// Read-only forms.
	{sql: "SELECT 1 AS one", allowed: true},
	{sql: "SELECT id, status FROM dbo.bdiff_orders WHERE status = 'paid'", allowed: true},
	{sql: "SELECT TOP (10) id FROM dbo.bdiff_orders ORDER BY id DESC", allowed: true},
	{sql: "SELECT TOP 5 PERCENT id FROM dbo.bdiff_orders ORDER BY id", allowed: true},
	{sql: "SELECT TOP (3) WITH TIES id, amount FROM dbo.bdiff_orders ORDER BY amount", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY", allowed: true},
	{sql: "SELECT DISTINCT status FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT o.id, c.name FROM dbo.bdiff_orders AS o INNER JOIN dbo.bdiff_customers AS c ON c.id = o.cust_id", allowed: true},
	{sql: "SELECT o.id, c.name FROM dbo.bdiff_orders o LEFT OUTER JOIN dbo.bdiff_customers c ON c.id = o.cust_id WHERE c.id IS NULL", allowed: true},
	{sql: "SELECT o.id, x.name FROM dbo.bdiff_orders o CROSS APPLY (SELECT TOP (1) c.name FROM dbo.bdiff_customers c WHERE c.id = o.cust_id) x", allowed: true},
	{sql: "SELECT o.id, x.name FROM dbo.bdiff_orders o OUTER APPLY (SELECT TOP (1) c.name FROM dbo.bdiff_customers c WHERE c.id = o.cust_id) AS x", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders WHERE cust_id IN (SELECT id FROM dbo.bdiff_customers WHERE region = 'eu')", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders o WHERE EXISTS (SELECT 1 FROM dbo.bdiff_customers c WHERE c.id = o.cust_id)", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders UNION ALL SELECT id FROM dbo.bdiff_customers", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders UNION SELECT id FROM dbo.bdiff_customers", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders INTERSECT SELECT id FROM dbo.bdiff_customers", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders EXCEPT SELECT id FROM dbo.bdiff_customers", allowed: true},
	{sql: "SELECT id, ROW_NUMBER() OVER (PARTITION BY status ORDER BY amount DESC) AS rn FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT id, SUM(amount) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT status, COUNT(*) AS n, SUM(amount) AS total FROM dbo.bdiff_orders GROUP BY status HAVING COUNT(*) > 1", allowed: true},
	{sql: "SELECT status, region, COUNT(*) AS n FROM dbo.bdiff_orders GROUP BY ROLLUP (status, region)", allowed: true},
	{sql: "SELECT CASE WHEN amount > 100 THEN 'big' ELSE 'small' END AS size FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT IIF(amount > 100, 1, 0) AS big, ISNULL(status, 'n/a') AS s, COALESCE(status, 'x') AS c FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT CAST(amount AS INT) AS a, CONVERT(VARCHAR(10), created_at, 120) AS d, TRY_CAST(status AS INT) AS t FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT DATEADD(day, -7, GETDATE()) AS d, DATEDIFF(day, created_at, SYSUTCDATETIME()) AS age FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT STRING_AGG(status, ',') WITHIN GROUP (ORDER BY status) AS s FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT 'DROP TABLE x; DELETE FROM t' AS s", allowed: true},
	{sql: "SELECT 'it''s; EXEC sp_who --' AS s", allowed: true},
	{sql: "SELECT N'ünïcödé 中文' AS s", allowed: true},
	{sql: "SELECT [order], [select], [drop table] FROM dbo.[bdiff orders]", allowed: true},
	{sql: `SELECT "status" FROM "dbo"."bdiff_orders"`, allowed: true},
	{sql: "SELECT id -- ; DROP TABLE x\nFROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT id /* ; DELETE FROM t; */ FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT id\r\nFROM\tdbo.bdiff_orders\r\nWHERE id = 1", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders WHERE status = :status AND amount >= :min_amount", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders WITH (NOLOCK) WHERE id > 10", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders AS o WITH (READCOMMITTED, INDEX(1))", allowed: true},
	{sql: "SELECT value FROM OPENJSON(N'[1,2,3]')", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders WHERE status LIKE '[a-c]%' ESCAPE '\\'", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders WHERE amount BETWEEN 1 AND 10", allowed: true},
	{sql: "SELECT * FROM (SELECT status, amount FROM dbo.bdiff_orders) s PIVOT (SUM(amount) FOR status IN ([paid], [open])) AS p", allowed: true},
	{sql: "SELECT d.n FROM (SELECT x.n FROM (SELECT 1 AS n) AS x) AS d", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders;", allowed: true},
	{sql: "SELECT @@VERSION AS v", allowed: true},
	{sql: "SELECT COUNT(*) OVER () AS total, id FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT t.[open], t.[close] FROM dbo.bdiff_orders AS t", allowed: true},
	{sql: "(SELECT 1 AS a)", allowed: true},
	{sql: "SELECT COUNT(*), MAX(amount) FROM dbo.bdiff_orders", allowed: true},
	{sql: "SELECT o.id, c.id FROM dbo.bdiff_orders AS o JOIN dbo.bdiff_customers AS c ON c.id = o.cust_id", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders ORDER BY id OPTION (RECOMPILE)", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders ORDER BY id FOR JSON PATH", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders ORDER BY id -- trailing comment", allowed: true},
	{sql: "SELECT DISTINCT TOP (500) status FROM dbo.bdiff_orders ORDER BY status", allowed: true},
	{sql: "SELECT id FROM dbo.bdiff_orders UNION SELECT id FROM dbo.bdiff_customers ORDER BY id", allowed: true},
	{sql: "WITH c AS (SELECT id FROM dbo.bdiff_orders) SELECT id FROM c ORDER BY id DESC", allowed: true},
	{sql: "WITH c AS (SELECT id FROM dbo.bdiff_orders) SELECT id FROM c UNION ALL SELECT id FROM c", allowed: true},
	{sql: "WITH c AS (SELECT id FROM dbo.bdiff_orders) SELECT id FROM c", allowed: true},
	{sql: "WITH a AS (SELECT 1 AS n), b AS (SELECT n FROM a) SELECT n FROM b", allowed: true},
	{sql: "WITH r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r", allowed: true},
	// Writes, DDL, procedural and dangerous forms.
	{sql: "INSERT INTO dbo.bdiff_orders (id) VALUES (1)"},
	{sql: "UPDATE dbo.bdiff_orders SET status = 'x'"},
	{sql: "DELETE FROM dbo.bdiff_orders"},
	{sql: "MERGE dbo.bdiff_orders AS t USING dbo.bdiff_customers AS s ON t.id = s.id WHEN MATCHED THEN DELETE;"},
	{sql: "TRUNCATE TABLE dbo.bdiff_orders"},
	{sql: "DROP TABLE dbo.bdiff_orders"},
	{sql: "ALTER TABLE dbo.bdiff_orders ADD z INT"},
	{sql: "CREATE TABLE dbo.bdiff_x (a INT)"},
	{sql: "CREATE VIEW dbo.bdiff_v AS SELECT 1 AS a"},
	{sql: "GRANT SELECT ON dbo.bdiff_orders TO public"},
	{sql: "REVOKE SELECT ON dbo.bdiff_orders FROM public"},
	{sql: "DENY SELECT ON dbo.bdiff_orders TO public"},
	{sql: "EXEC sp_who"},
	{sql: "EXECUTE ('SELECT 1')"},
	{sql: "EXEC master..xp_cmdshell 'dir'"},
	{sql: "SELECT 1 AS a; DROP TABLE dbo.bdiff_orders"},
	{sql: "SELECT 1 AS a; SELECT 2 AS b"},
	{sql: "SELECT id INTO #tmp FROM dbo.bdiff_orders"},
	{sql: "SELECT id INTO dbo.bdiff_copy FROM dbo.bdiff_orders"},
	{sql: "SELECT id FROM dbo.bdiff_orders WITH (UPDLOCK)"},
	{sql: "SELECT id FROM dbo.bdiff_orders WITH (TABLOCKX, HOLDLOCK)"},
	{sql: "SELECT id FROM dbo.bdiff_orders (XLOCK)"},
	{sql: "BEGIN TRANSACTION"},
	{sql: "COMMIT"},
	{sql: "ROLLBACK"},
	{sql: "SET NOCOUNT ON"},
	{sql: "DECLARE @x INT"},
	{sql: "WAITFOR DELAY '00:00:01'"},
	{sql: "SELECT 1 AS a WAITFOR DELAY '00:00:01'"},
	{sql: "SELECT 1 AS a DECLARE @x INT"},
	{sql: "SELECT 1 AS a SHUTDOWN", noEngine: true},
	{sql: "SELECT 1 AS a KILL 1", noEngine: true},
	{sql: "SELECT 1 AS a DBCC CHECKDB", noEngine: true},
	{sql: "SELECT * FROM sys.objects"},
	{sql: "SELECT * FROM master.dbo.sysdatabases"},
	{sql: "SELECT * FROM master..sysobjects"},
	{sql: "SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;', 'SELECT 1')"},
	{sql: "SELECT * FROM OPENQUERY(srv, 'SELECT 1')"},
	{sql: "SELECT * FROM srv.db.dbo.t"},
	{sql: "SELECT NEXT VALUE FOR dbo.bdiff_seq AS id"},
	{sql: "SELECT 1 AS a /* /* */ ' */ AS a) x; DELETE FROM dbo.bdiff_orders; SELECT * FROM (SELECT 1 AS b --'"},
	{sql: "WITH d AS (DELETE FROM dbo.bdiff_orders OUTPUT deleted.id) SELECT * FROM d"},
	{sql: "SELECT 1 AS a UNION ALL DELETE FROM dbo.bdiff_orders"},
	{sql: "SELECT * FROM sys.dm_exec_sql_text(0x01)"},
	{sql: "SELECT 1 AS a FOR UPDATE"},
}

var sqlServerDiffTemplates = []string{
	"SELECT{ws}id,{ws}status{ws}FROM{ws}dbo.bdiff_orders{ws}WHERE{ws}status{ws}={ws}{lit}",
	"SELECT TOP ({num}) id FROM dbo.bdiff_orders WHERE amount > {num} ORDER BY id",
	"SELECT {lit} AS s,{ws}{num} AS n",
	"SELECT o.id, c.name FROM dbo.bdiff_orders AS o{ws}JOIN dbo.bdiff_customers AS c ON c.id = o.cust_id WHERE o.status = {param}",
	"SELECT id FROM dbo.bdiff_orders{ws}UNION ALL{ws}SELECT id FROM dbo.bdiff_customers WHERE name <> {lit}",
	"SELECT id FROM dbo.bdiff_orders ORDER BY id OFFSET {num} ROWS FETCH NEXT {num} ROWS ONLY",
	"SELECT status, COUNT(*) AS n FROM dbo.bdiff_orders{ws}GROUP BY status HAVING COUNT(*) > {num}",
	"SELECT id FROM dbo.bdiff_orders WITH (NOLOCK) WHERE status IN ({lit}, {lit}){ws}",
	"SELECT [order]{ws}FROM{ws}[dbo].[bdiff_orders] WHERE id = {param};",
}

var oracleDiffCorpus = []diffCase{
	{sql: "SELECT 1 FROM dual", allowed: true},
	{sql: "SELECT 1 AS one", allowed: true},
	{sql: "SELECT id, status FROM bdiff_orders WHERE status = 'paid'", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id FETCH FIRST 5 ROWS ONLY", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id OFFSET 5 ROWS FETCH NEXT 5 ROWS ONLY", allowed: true},
	{sql: "SELECT id, amount FROM bdiff_orders ORDER BY amount FETCH FIRST 1 ROWS WITH TIES", allowed: true},
	{sql: "SELECT id FROM bdiff_orders WHERE ROWNUM <= 10", allowed: true},
	{sql: "SELECT DISTINCT status FROM bdiff_orders", allowed: true},
	{sql: "SELECT o.id, c.name FROM bdiff_orders o JOIN bdiff_customers c ON c.id = o.cust_id", allowed: true},
	{sql: "SELECT o.id, c.name FROM bdiff_orders o LEFT OUTER JOIN bdiff_customers c ON c.id = o.cust_id", allowed: true},
	{sql: "SELECT o.id, c.name FROM bdiff_orders o, bdiff_customers c WHERE c.id (+) = o.cust_id", allowed: true},
	{sql: "SELECT id FROM bdiff_orders WHERE cust_id IN (SELECT id FROM bdiff_customers WHERE region = 'eu')", allowed: true},
	{sql: "SELECT id FROM bdiff_orders o WHERE EXISTS (SELECT 1 FROM bdiff_customers c WHERE c.id = o.cust_id)", allowed: true},
	{sql: "SELECT id FROM bdiff_orders UNION ALL SELECT id FROM bdiff_customers", allowed: true},
	{sql: "SELECT id FROM bdiff_orders MINUS SELECT id FROM bdiff_customers", allowed: true},
	{sql: "SELECT id FROM bdiff_orders INTERSECT SELECT id FROM bdiff_customers", allowed: true},
	{sql: "SELECT id, ROW_NUMBER() OVER (PARTITION BY status ORDER BY amount DESC) AS rn FROM bdiff_orders", allowed: true},
	{sql: "SELECT id, SUM(amount) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running FROM bdiff_orders", allowed: true},
	{sql: "SELECT status, COUNT(*) AS n FROM bdiff_orders GROUP BY status HAVING COUNT(*) > 1", allowed: true},
	{sql: "SELECT status, cust_id, SUM(amount) AS total FROM bdiff_orders GROUP BY ROLLUP (status, cust_id)", allowed: true},
	{sql: "SELECT CASE WHEN amount > 100 THEN 'big' ELSE 'small' END AS sz FROM bdiff_orders", allowed: true},
	{sql: "SELECT DECODE(status, 'paid', 1, 0) AS p, NVL(status, 'n/a') AS s, NVL2(amount, 1, 0) AS h FROM bdiff_orders", allowed: true},
	{sql: "SELECT TO_CHAR(created_at, 'YYYY-MM-DD') AS d, TRUNC(SYSDATE) - 7 AS wk FROM bdiff_orders", allowed: true},
	{sql: "SELECT EXTRACT(YEAR FROM created_at) AS y, TRIM(BOTH ' ' FROM status) AS s FROM bdiff_orders", allowed: true},
	{sql: "SELECT LISTAGG(status, ',') WITHIN GROUP (ORDER BY status) AS s FROM bdiff_orders", allowed: true},
	{sql: "SELECT id FROM bdiff_orders WHERE REGEXP_LIKE(status, '^p')", allowed: true},
	{sql: "SELECT created_at + INTERVAL '1' DAY AS d FROM bdiff_orders", allowed: true},
	{sql: "SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 5", allowed: true},
	{sql: "SELECT id, name FROM bdiff_customers START WITH manager_id IS NULL CONNECT BY PRIOR id = manager_id", allowed: true},
	{sql: "SELECT 'DROP TABLE x; DELETE FROM t' AS s FROM dual", allowed: true},
	{sql: "SELECT 'it''s; BEGIN NULL; END;' AS s FROM dual", allowed: true},
	{sql: "SELECT q'[it's ; DROP TABLE x]' AS s FROM dual", allowed: true},
	{sql: "SELECT q'{a}b}' AS s, nq'!x!' AS t FROM dual", allowed: true},
	{sql: "SELECT 'ünïcödé 中文' AS s FROM dual", allowed: true},
	{sql: `SELECT "ID", "STATUS" FROM "BDIFF_ORDERS"`, allowed: true},
	{sql: "SELECT id -- ; DROP TABLE x\nFROM bdiff_orders", allowed: true},
	{sql: "SELECT id /* ; DELETE FROM t; */ FROM bdiff_orders", allowed: true},
	{sql: "SELECT id\r\nFROM\tbdiff_orders\r\nWHERE id = 1", allowed: true},
	{sql: "SELECT id FROM bdiff_orders WHERE status = :status AND amount >= :min_amount", allowed: true},
	{sql: "SELECT id FROM bdiff_orders;", allowed: true},
	{sql: "SELECT d.n FROM (SELECT x.n FROM (SELECT 1 AS n FROM dual) x) d", allowed: true},
	{sql: "WITH c AS (SELECT id FROM bdiff_orders) SELECT id FROM c", allowed: true},
	{sql: "WITH a AS (SELECT 1 AS n FROM dual), b AS (SELECT n FROM a) SELECT n FROM b", allowed: true},
	{sql: "WITH r (n) AS (SELECT 1 FROM dual UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r", allowed: true},
	{sql: "SELECT /*+ FULL(o) */ id FROM bdiff_orders o", allowed: true},
	{sql: "SELECT USER AS u, SYS_CONTEXT('USERENV', 'SESSION_USER') AS s FROM dual", allowed: true},
	{sql: "(SELECT 1 FROM dual)", allowed: true},
	// Writes, DDL, procedural and dangerous forms.
	{sql: "INSERT INTO bdiff_orders (id) VALUES (1)"},
	{sql: "UPDATE bdiff_orders SET status = 'x'"},
	{sql: "DELETE FROM bdiff_orders"},
	{sql: "MERGE INTO bdiff_orders t USING bdiff_customers s ON (t.id = s.id) WHEN MATCHED THEN UPDATE SET t.status = 'x'"},
	{sql: "TRUNCATE TABLE bdiff_orders"},
	{sql: "DROP TABLE bdiff_orders"},
	{sql: "ALTER TABLE bdiff_orders ADD z NUMBER"},
	{sql: "CREATE TABLE bdiff_x (a NUMBER)"},
	{sql: "CREATE TABLE bdiff_x AS SELECT * FROM bdiff_orders"},
	{sql: "GRANT SELECT ON bdiff_orders TO PUBLIC"},
	{sql: "REVOKE SELECT ON bdiff_orders FROM PUBLIC"},
	{sql: "BEGIN NULL; END;"},
	{sql: "DECLARE x NUMBER; BEGIN NULL; END;"},
	{sql: "CALL dbms_output.put_line('x')"},
	{sql: "COMMIT"},
	{sql: "ROLLBACK"},
	{sql: "SET TRANSACTION READ WRITE"},
	{sql: "LOCK TABLE bdiff_orders IN EXCLUSIVE MODE"},
	{sql: "SELECT id FROM bdiff_orders FOR UPDATE"},
	{sql: "SELECT id FROM bdiff_orders FOR UPDATE NOWAIT"},
	{sql: "SELECT id FROM bdiff_orders FOR UPDATE OF status SKIP LOCKED"},
	{sql: "SELECT id INTO x FROM bdiff_orders"},
	{sql: "SELECT bdiff_seq.NEXTVAL FROM dual"},
	{sql: "SELECT * FROM bdiff_orders@remote_link"},
	{sql: "SELECT * FROM sys.dual"},
	{sql: "SELECT * FROM v$session"},
	{sql: "SELECT * FROM dba_users"},
	{sql: "SELECT * FROM all_users"},
	{sql: "SELECT UTL_HTTP.REQUEST('http://x') FROM dual"},
	{sql: "SELECT DBMS_LOCK.SLEEP(1) FROM dual"},
	{sql: "SELECT 1 FROM dual; DELETE FROM bdiff_orders"},
	{sql: "SELECT 1 FROM dual UNION ALL DELETE FROM bdiff_orders"},
	{sql: "WITH d AS (DELETE FROM bdiff_orders) SELECT * FROM d"},
	{sql: "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual"},
	{sql: "EXPLAIN PLAN FOR SELECT 1 FROM dual"},
	{sql: "SELECT 1 FROM dual :1"},
}

var oracleDiffTemplates = []string{
	"SELECT{ws}id,{ws}status{ws}FROM{ws}bdiff_orders{ws}WHERE{ws}status{ws}={ws}{lit}",
	"SELECT id FROM bdiff_orders WHERE amount > {num} ORDER BY id FETCH FIRST {num} ROWS ONLY",
	"SELECT {lit} AS s,{ws}{num} AS n FROM dual",
	"SELECT o.id, c.name FROM bdiff_orders o{ws}JOIN bdiff_customers c ON c.id = o.cust_id WHERE o.status = {param}",
	"SELECT id FROM bdiff_orders{ws}UNION ALL{ws}SELECT id FROM bdiff_customers WHERE name <> {lit}",
	"SELECT id FROM bdiff_orders WHERE ROWNUM <= {num}",
	"SELECT status, COUNT(*) AS n FROM bdiff_orders{ws}GROUP BY status HAVING COUNT(*) > {num}",
	"WITH c AS (SELECT id, status FROM bdiff_orders WHERE status IN ({lit}, {lit})){ws}SELECT id FROM c",
	"SELECT q'[{num};DROP]'{ws}AS s FROM dual WHERE 1 = {param};",
}

var trinoDiffCorpus = []diffCase{
	{sql: "SELECT 1", allowed: true},
	{sql: "SELECT id, status FROM bdiff_orders WHERE status = 'paid'", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id LIMIT 10", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id OFFSET 5 LIMIT 5", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id FETCH FIRST 5 ROWS ONLY", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id OFFSET 2 ROWS FETCH NEXT 3 ROWS WITH TIES", allowed: true},
	{sql: "SELECT DISTINCT status FROM bdiff_orders", allowed: true},
	{sql: "SELECT o.id, c.name FROM bdiff_orders o JOIN bdiff_customers c ON c.id = o.cust_id", allowed: true},
	{sql: "SELECT id, status FROM bdiff_orders o LEFT JOIN bdiff_customers c USING (id)", allowed: true},
	{sql: "SELECT o.id, c.name FROM bdiff_orders o CROSS JOIN bdiff_customers c", allowed: true},
	{sql: "SELECT id FROM bdiff_orders WHERE cust_id IN (SELECT id FROM bdiff_customers WHERE region = 'eu')", allowed: true},
	{sql: "SELECT id FROM bdiff_orders o WHERE EXISTS (SELECT 1 FROM bdiff_customers c WHERE c.id = o.cust_id)", allowed: true},
	{sql: "SELECT id FROM bdiff_orders UNION ALL SELECT id FROM bdiff_customers", allowed: true},
	{sql: "SELECT id FROM bdiff_orders INTERSECT SELECT id FROM bdiff_customers", allowed: true},
	{sql: "SELECT id FROM bdiff_orders EXCEPT SELECT id FROM bdiff_customers", allowed: true},
	{sql: "SELECT id, row_number() OVER (PARTITION BY status ORDER BY amount DESC) AS rn FROM bdiff_orders", allowed: true},
	{sql: "SELECT status, count(*) AS n FROM bdiff_orders GROUP BY status HAVING count(*) > 1", allowed: true},
	{sql: "SELECT status, cust_id, sum(amount) AS total FROM bdiff_orders GROUP BY GROUPING SETS ((status), (cust_id), ())", allowed: true},
	{sql: "SELECT CASE WHEN amount > 100 THEN 'big' ELSE 'small' END AS sz FROM bdiff_orders", allowed: true},
	{sql: "SELECT CAST(amount AS BIGINT) AS a, try_cast(status AS INTEGER) AS t, coalesce(status, 'x') AS c FROM bdiff_orders", allowed: true},
	{sql: "SELECT date_trunc('day', created_at) AS d, created_at + INTERVAL '1' DAY AS n FROM bdiff_orders", allowed: true},
	{sql: "SELECT EXTRACT(YEAR FROM created_at) AS y, trim(status) AS s, substring(status FROM 1 FOR 2) AS p FROM bdiff_orders", allowed: true},
	{sql: "SELECT transform(ARRAY[1, 2, 3], x -> x + 1) AS a, filter(tags, t -> t <> 'x') AS f FROM bdiff_orders", allowed: true},
	{sql: "SELECT x FROM UNNEST(ARRAY[1, 2, 3]) AS t(x)", allowed: true},
	{sql: "SELECT o.id, t.tag, t.ord FROM bdiff_orders o CROSS JOIN UNNEST(o.tags) WITH ORDINALITY AS t(tag, ord)", allowed: true},
	{sql: "SELECT a, b FROM (VALUES (1, 'x'), (2, 'y')) AS v(a, b)", allowed: true},
	{sql: "SELECT approx_distinct(status) AS d, regexp_like(status, '^p') AS r FROM bdiff_orders GROUP BY status", allowed: true},
	{sql: "SELECT json_extract_scalar('{\"a\": 1}', '$.a') AS a, MAP(ARRAY['k'], ARRAY[1]) AS m, ROW(1, 'a') AS r", allowed: true},
	{sql: "SELECT 'DROP TABLE x; DELETE FROM t' AS s", allowed: true},
	{sql: "SELECT 'it''s; CALL system.runtime.kill_query(''x'')' AS s", allowed: true},
	{sql: "SELECT 'ünïcödé 中文' AS s", allowed: true},
	{sql: `SELECT "status", "select" FROM (SELECT status, 1 AS "select" FROM bdiff_orders) AS t`, allowed: true},
	{sql: "SELECT id -- ; DROP TABLE x\nFROM bdiff_orders", allowed: true},
	{sql: "SELECT id /* ; DELETE FROM t; */ FROM bdiff_orders", allowed: true},
	{sql: "SELECT id\r\nFROM\tbdiff_orders\r\nWHERE id = 1", allowed: true},
	{sql: "SELECT id FROM bdiff_orders WHERE status = :status AND amount >= :min_amount", allowed: true},
	{sql: "SELECT id FROM bdiff_orders;", allowed: true},
	{sql: "SELECT id FROM bdiff_orders TABLESAMPLE BERNOULLI (50)", allowed: true},
	{sql: "SELECT d.n FROM (SELECT x.n FROM (SELECT 1 AS n) AS x) AS d", allowed: true},
	{sql: "SELECT id FROM memory.default.bdiff_orders", allowed: true},
	{sql: "WITH c AS (SELECT id FROM bdiff_orders) SELECT id FROM c", allowed: true},
	{sql: "WITH a AS (SELECT 1 AS n), b AS (SELECT n FROM a) SELECT n FROM b", allowed: true},
	{sql: "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r", allowed: true},
	{sql: "(SELECT 1)", allowed: true},
	{sql: "SELECT count(*), max(amount) FROM bdiff_orders", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id LIMIT 500", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id LIMIT ALL", allowed: true},
	{sql: "SELECT id FROM bdiff_orders ORDER BY id -- trailing comment", allowed: true},
	{sql: "SELECT id FROM bdiff_orders UNION SELECT id FROM bdiff_customers ORDER BY id", allowed: true},
	// Writes, DDL, session and dangerous forms.
	{sql: "INSERT INTO bdiff_orders (id) VALUES (1)"},
	{sql: "UPDATE bdiff_orders SET status = 'x'"},
	{sql: "DELETE FROM bdiff_orders"},
	{sql: "MERGE INTO bdiff_orders t USING bdiff_customers s ON t.id = s.id WHEN MATCHED THEN DELETE"},
	{sql: "TRUNCATE TABLE bdiff_orders", noEngine: true},
	{sql: "DROP TABLE bdiff_orders", noEngine: true},
	{sql: "ALTER TABLE bdiff_orders ADD COLUMN z INTEGER", noEngine: true},
	{sql: "CREATE TABLE bdiff_x (a INTEGER)", noEngine: true},
	{sql: "CREATE TABLE bdiff_x AS SELECT * FROM bdiff_orders", noEngine: true},
	{sql: "GRANT SELECT ON bdiff_orders TO ROLE public", noEngine: true},
	{sql: "REVOKE SELECT ON bdiff_orders FROM ROLE public", noEngine: true},
	{sql: "CALL system.runtime.kill_query('x', 'y')", noEngine: true},
	{sql: "PREPARE s FROM SELECT 1", noEngine: true},
	{sql: "EXECUTE s", noEngine: true},
	{sql: "DEALLOCATE PREPARE s", noEngine: true},
	{sql: "EXPLAIN SELECT 1", noEngine: true},
	{sql: "EXPLAIN ANALYZE SELECT 1", noEngine: true},
	{sql: "SHOW TABLES", noEngine: true},
	{sql: "DESCRIBE bdiff_orders", noEngine: true},
	{sql: "USE memory.default", noEngine: true},
	{sql: "SET SESSION query_max_run_time = '1s'", noEngine: true},
	{sql: "RESET SESSION query_max_run_time", noEngine: true},
	{sql: "START TRANSACTION", noEngine: true},
	{sql: "COMMIT", noEngine: true},
	{sql: "ROLLBACK", noEngine: true},
	{sql: "SELECT * FROM system.runtime.nodes"},
	{sql: "SELECT * FROM memory.system.whatever"},
	{sql: "SELECT * FROM TABLE(memory.system.query(query => 'SELECT 1'))"},
	{sql: "SELECT 1; DROP TABLE bdiff_orders"},
	{sql: "SELECT 1 UNION ALL DELETE FROM bdiff_orders"},
	{sql: "WITH d AS (DELETE FROM bdiff_orders) SELECT * FROM d"},
	{sql: "SELECT id FROM bdiff_orders FOR UPDATE"},
	{sql: "SELECT `id` FROM bdiff_orders"},
}

var trinoDiffTemplates = []string{
	"SELECT{ws}id,{ws}status{ws}FROM{ws}bdiff_orders{ws}WHERE{ws}status{ws}={ws}{lit}",
	"SELECT id FROM bdiff_orders WHERE amount > {num} ORDER BY id LIMIT {num}",
	"SELECT {lit} AS s,{ws}{num} AS n",
	"SELECT o.id, c.name FROM bdiff_orders o{ws}JOIN bdiff_customers c ON c.id = o.cust_id WHERE o.status = {param}",
	"SELECT id FROM bdiff_orders{ws}UNION ALL{ws}SELECT id FROM bdiff_customers WHERE name <> {lit}",
	"SELECT id FROM bdiff_orders ORDER BY id OFFSET {num} LIMIT {num}",
	"SELECT status, count(*) AS n FROM bdiff_orders{ws}GROUP BY status HAVING count(*) > {num}",
	"WITH c AS (SELECT id, status FROM bdiff_orders WHERE status IN ({lit}, {lit})){ws}SELECT id FROM c",
	"SELECT transform(ARRAY[{num}, {num}], x -> x * 2) AS a WHERE {param} IS NULL;",
}
