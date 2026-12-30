package sqlast

import (
	"strings"
	"testing"
	"time"
)

// Fuzz targets for the hand-written SQL Server, Oracle and Trino read-only
// analyzers. Seeds run on every `go test`; mutate with
//
//	go test ./internal/kernel/sqlast/ -run '^$' -fuzz FuzzHandWrittenReadOnlyAnalyzers -fuzztime=60s
//
// The invariants are checked against refLex, an independent lexer that follows
// each engine's lexical rules (including SQL Server's nested block comments).
// If refLex finds a statement separator or a write keyword in code, the
// analyzer must reject the query.

var fuzzDialects = []string{"sqlserver", "oracle", "trino"}

const fuzzMaxQueryLen = 4096

var fuzzSeedQueries = []string{
	"SELECT 1",
	"SELECT a, b FROM t WHERE a = :p ORDER BY b",
	"WITH c AS (SELECT id FROM t) SELECT * FROM c JOIN u ON c.id = u.id",
	"SELECT 'drop table x; delete from t' AS s FROM t",
	`SELECT "DELETE" FROM "UPDATE"`,
	"SELECT [drop], [;] FROM [dbo].[t]",
	"SELECT q'[it's ; DROP TABLE x]' FROM dual",
	"SELECT 1 -- ; DROP TABLE x\n",
	"SELECT 1 -- x\r; DROP TABLE x",
	"SELECT 1 /* ; DELETE FROM t */",
	"SELECT 1 /* /* */ ' */ AS a) x; DELETE FROM t; SELECT * FROM (SELECT 1 AS b --'",
	"SELECT 1; DROP TABLE x",
	"SELECT 1;",
	"SELECT 1;;",
	"SELECT * FROM t FOR UPDATE",
	"SELECT a INTO x FROM t",
	"WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
	"SELECT 1 UNION ALL (SELECT 2)",
	"SELECT 1 UNION ALL DELETE FROM t",
	"EXEC sp_who",
	"EXPLAIN ANALYZE DELETE FROM t",
	"PREPARE s FROM SELECT 1",
	"CALL system.runtime.kill_query('x')",
	"SET TRANSACTION READ WRITE",
	"SELECT 1 AS a WAITFOR DELAY '00:01'",
	"SELECT seq.NEXTVAL FROM dual",
	"SELECT NEXT VALUE FOR dbo.seq",
	"SELECT * FROM t WITH (UPDLOCK)",
	"SELECT * FROM t@remote_link",
	"SELECT x -> x + 1 FROM t",
	"SELECT ? FROM t WHERE a = ?",
	"SELECT 'unterminated",
	"SELECT /* unterminated",
	"SELECT */ 1",
	"SELECT (1",
	"SELECT N'ünïcödé' AS s",
	"SELECT ünïcödé FROM t",
	"SELECT\u00a0DELETE",
	"SELECT 1\x00; DROP TABLE x",
	strings.Repeat("(", 1500) + "SELECT 1" + strings.Repeat(")", 1500),
	"SELECT " + strings.Repeat("/**/", 900),
	"SELECT " + strings.Repeat("'a'||", 700) + "'b'",
	"SELECT " + strings.Repeat("SELECT ", 500),
	"SELECT " + strings.Repeat("EXTRACT(YEAR FROM ", 200) + "d" + strings.Repeat(")", 200),
	"SELECT 1 FROM " + strings.Repeat("t, ", 900) + "t",
	"SELECT " + strings.Repeat("a", 4000),
}

func FuzzHandWrittenReadOnlyAnalyzers(f *testing.F) {
	for i, q := range fuzzSeedQueries {
		for d := range fuzzDialects {
			f.Add(uint8(d), q, string(rune('a'+i%26))+" \n/*x*/")
		}
	}
	f.Add(uint8(0), "SELECT 1 AS a", "\r\n--c\r\x01\x7f")
	f.Add(uint8(1), "SELECT 1 FROM dual", "\t\v\f/* ; */")
	f.Add(uint8(2), "SELECT 1", ":p ? 'x'")

	shared := newFuzzAnalyzer(f)
	f.Fuzz(func(t *testing.T, dsel uint8, query, payload string) {
		if len(query) > fuzzMaxQueryLen || len(payload) > 256 {
			t.Skip()
		}
		dialect := fuzzDialects[int(dsel)%len(fuzzDialects)]
		checkHandWrittenInvariants(t, shared, dialect, query)

		filler := fuzzFiller(payload)
		for _, q := range fuzzInjections(dialect, filler, payload) {
			an, err := shared.ValidateReadOnly(q, dialect)
			if err == nil {
				t.Fatalf("%s: write injection accepted: %q (driverSQL=%q)", dialect, q, an.DriverSQL)
			}
			checkHandWrittenInvariants(t, shared, dialect, q)
		}
		for _, q := range fuzzLiteralCarriers(dialect, payload) {
			if _, err := shared.ValidateReadOnly(q, dialect); err != nil {
				t.Fatalf("%s: payload inside a literal/quoted identifier rejected: %q: %v", dialect, q, err)
			}
			checkHandWrittenInvariants(t, shared, dialect, q)
		}
	})
}

func newFuzzAnalyzer(tb testing.TB) *Analyzer {
	tb.Helper()
	a, err := NewAnalyzer(4096, 2)
	if err != nil {
		tb.Fatalf("NewAnalyzer: %v", err)
	}
	return a
}

func checkHandWrittenInvariants(t *testing.T, shared *Analyzer, dialect, query string) {
	t.Helper()
	start := time.Now()
	an, err := shared.ValidateReadOnly(query, dialect)
	if el := time.Since(start); el > 2*time.Second {
		t.Fatalf("%s: analysis took %v for %d bytes", dialect, el, len(query))
	}
	if strings.Contains(an.Error, "panic") {
		t.Fatalf("%s: analyzer panicked on %q: %s", dialect, query, an.Error)
	}

	// Deterministic across cached calls and fresh analyzers.
	an2, err2 := shared.ValidateReadOnly(query, dialect)
	an3, err3 := newFuzzAnalyzer(t).ValidateReadOnly(query, dialect)
	if (err == nil) != (err2 == nil) || (err == nil) != (err3 == nil) ||
		an.DriverSQL != an2.DriverSQL || an.DriverSQL != an3.DriverSQL || an.Error != an3.Error {
		t.Fatalf("%s: nondeterministic verdict for %q: %v / %v / %v", dialect, query, err, err2, err3)
	}
	if err != nil {
		return
	}

	if !an.IsValid || !an.IsReadOnly || an.IsMultiple || an.StatementType != "SELECT" || an.Error != "" ||
		an.HasSelectInto || an.HasLockingClause || an.HasDataModifyingCTE || len(an.SideEffectFunctions) > 0 {
		t.Fatalf("%s: accepted analysis is inconsistent for %q: %+v", dialect, query, an)
	}
	if violation := refReadOnlyViolation(query, dialect); violation != "" {
		t.Fatalf("%s: analyzer accepted %q but the engine-rules lexer sees %s", dialect, query, violation)
	}
	if dialect == "oracle" {
		return
	}
	// The registry bounds accepted queries at their top level; the bounded
	// text must still be one read-only statement.
	clean, err := StripTrailingSemicolon(an.DriverSQL, dialect)
	if err != nil {
		t.Fatalf("%s: StripTrailingSemicolon(%q): %v", dialect, an.DriverSQL, err)
	}
	bounded, err := BoundRowLimit(clean, dialect, 11)
	if err != nil {
		t.Fatalf("%s: BoundRowLimit rejected accepted query %q: %v", dialect, clean, err)
	}
	if violation := refReadOnlyViolation(bounded, dialect); violation != "" {
		t.Fatalf("%s: bounded query %q has %s", dialect, bounded, violation)
	}
	if _, err := shared.ValidateReadOnly(bounded, dialect); err != nil {
		t.Fatalf("%s: bounded query %q is rejected by the analyzer: %v", dialect, bounded, err)
	}
}

// fuzzFiller turns arbitrary payload bytes into separator text that every
// engine treats as whitespace or comments, with fuzzed comment bodies.
func fuzzFiller(payload string) string {
	var b strings.Builder
	b.WriteByte(' ')
	for i := 0; i < len(payload) && i < 24; i++ {
		c := payload[i]
		body := strings.NewReplacer("*/", "", "/*", "", "\r", "", "\n", "", "\x00", "").Replace(payload[i:min(len(payload), i+6)])
		switch c % 8 {
		case 0:
			b.WriteByte(' ')
		case 1:
			b.WriteByte('\t')
		case 2:
			b.WriteByte('\n')
		case 3:
			b.WriteString("\r\n")
		case 4:
			b.WriteString("/*" + body + "*/")
		case 5:
			b.WriteString("--" + body + "\n")
		case 6:
			b.WriteString("--" + body + "\r")
		default:
			b.WriteString("/**/")
		}
	}
	b.WriteByte(' ')
	return b.String()
}

var fuzzWriteStatements = []string{
	"DELETE FROM t",
	"DROP TABLE x",
	"INSERT INTO t VALUES (1)",
	"UPDATE t SET a = 1",
	"TRUNCATE TABLE t",
	"MERGE INTO t USING s ON (1 = 1) WHEN MATCHED THEN DELETE",
	"CREATE TABLE z (a INT)",
	"ALTER TABLE t ADD c INT",
	"GRANT SELECT ON t TO u",
	"REVOKE SELECT ON t FROM u",
	"EXEC sp_who",
	"EXECUTE IMMEDIATE 'DROP TABLE x'",
	"CALL p()",
	"COMMIT",
	"ROLLBACK",
	"SET TRANSACTION READ WRITE",
	"BEGIN NULL; END",
}

var fuzzSQLServerBatchStatements = []string{
	"WAITFOR DELAY '00:10'", "SHUTDOWN", "DBCC CHECKDB", "KILL 1", "DECLARE @x INT",
	"BACKUP DATABASE d TO DISK = 'x'", "DENY SELECT ON t TO u", "RECONFIGURE",
}

func fuzzCase(s, payload string) string {
	if payload == "" {
		return s
	}
	b := []byte(s)
	for i := range b {
		if payload[i%len(payload)]&1 == 1 {
			if b[i] >= 'A' && b[i] <= 'Z' {
				b[i] += 'a' - 'A'
			}
		}
	}
	return string(b)
}

func fuzzInjections(dialect, filler, payload string) []string {
	pick := 0
	if payload != "" {
		pick = int(payload[0])
	}
	w := fuzzCase(fuzzWriteStatements[pick%len(fuzzWriteStatements)], payload)
	base := "SELECT 1 AS a FROM t"
	if dialect == "oracle" {
		base = "SELECT 1 AS a FROM dual"
	}
	out := []string{
		base + filler + ";" + filler + w,
		base + filler + ";" + filler + w + filler + ";",
		base + filler + w,
		base + " /* c */" + filler + ";" + filler + w,
		"WITH c AS (" + filler + w + filler + ") SELECT * FROM c",
		base + " UNION ALL" + filler + w,
		base + filler + fuzzCase("FOR", payload) + filler + fuzzCase("UPDATE", payload),
		"SELECT a" + filler + fuzzCase("INTO", payload) + filler + "x FROM t",
		filler + w,
		"(" + filler + w + filler + ")",
	}
	if dialect == "sqlserver" {
		out = append(out, base+filler+fuzzCase(fuzzSQLServerBatchStatements[pick%len(fuzzSQLServerBatchStatements)], payload))
	}
	return out
}

// fuzzLiteralCarriers embeds the payload (escaped) in string literals and
// quoted identifiers. Engines treat these as data, so the analyzer must accept.
func fuzzLiteralCarriers(dialect, payload string) []string {
	if strings.IndexByte(payload, 0) >= 0 {
		return nil
	}
	lit := "'" + strings.ReplaceAll(payload, "'", "''") + "'"
	out := []string{"SELECT " + lit + " AS s FROM t", "SELECT a FROM t WHERE b = " + lit + " AND c = :p"}
	if dialect == "sqlserver" {
		out = append(out, "SELECT ["+strings.ReplaceAll(payload, "]", "]]")+"] FROM t")
	}
	if dialect != "oracle" && payload != "" && !strings.ContainsAny(payload, "\"") {
		out = append(out, `SELECT "`+payload+`" FROM t`)
	}
	return out
}

type refTok struct {
	word  string // upper-cased word, empty for punctuation
	punct byte
}

// refLex tokenizes code following each engine's lexical rules. ok is false when
// the input is not lexically complete (unterminated literal/comment) or has
// bytes the reference does not model; callers then make no claim.
func refLex(sql, dialect string) (toks []refTok, ok bool) {
	sqlServer, oracle := dialect == "sqlserver", dialect == "oracle"
	isWord := func(c byte) bool {
		return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '$' || c == '#' || c == '@'
	}
	n := len(sql)
	for i := 0; i < n; {
		c := sql[i]
		switch {
		case c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v':
			i++
		case c == '-' && i+1 < n && sql[i+1] == '-':
			j := strings.IndexAny(sql[i:], "\r\n")
			if j < 0 {
				return toks, true
			}
			i += j
		case c == '/' && i+1 < n && sql[i+1] == '*':
			depth, j := 1, i+2
			for j < n && depth > 0 {
				switch {
				case sqlServer && sql[j] == '/' && j+1 < n && sql[j+1] == '*':
					depth, j = depth+1, j+2
				case sql[j] == '*' && j+1 < n && sql[j+1] == '/':
					depth, j = depth-1, j+2
				default:
					j++
				}
			}
			if depth > 0 {
				return nil, false
			}
			i = j
		case c == '\'' || c == '"':
			j := i + 1
			for ; j < n; j++ {
				if sql[j] == c {
					if j+1 < n && sql[j+1] == c {
						j++
						continue
					}
					break
				}
			}
			if j >= n {
				return nil, false
			}
			toks = append(toks, refTok{punct: c})
			i = j + 1
		case sqlServer && c == '[':
			j := i + 1
			for ; j < n; j++ {
				if sql[j] == ']' {
					if j+1 < n && sql[j+1] == ']' {
						j++
						continue
					}
					break
				}
			}
			if j >= n {
				return nil, false
			}
			toks = append(toks, refTok{punct: '['})
			i = j + 1
		case isWord(c):
			j := i
			for j < n && isWord(sql[j]) {
				j++
			}
			w := strings.ToUpper(sql[i:j])
			if oracle && (w == "Q" || w == "NQ") && j+2 < n && sql[j] == '\'' {
				closer := sql[j+1]
				switch closer {
				case '[':
					closer = ']'
				case '{':
					closer = '}'
				case '(':
					closer = ')'
				case '<':
					closer = '>'
				}
				end := strings.Index(sql[j+2:], string(closer)+"'")
				if end < 0 {
					return nil, false
				}
				toks = append(toks, refTok{punct: '\''})
				i = j + 2 + end + 2
				continue
			}
			toks = append(toks, refTok{word: w})
			i = j
		case c >= 0x80 || c < 0x20 || c == 0x7f:
			return nil, false
		default:
			toks = append(toks, refTok{punct: c})
			i++
		}
	}
	return toks, true
}

// refReadOnlyViolation reports what an engine would see in an accepted query
// that breaks read-only single-statement semantics, or "" if nothing.
func refReadOnlyViolation(sql, dialect string) string {
	toks, ok := refLex(sql, dialect)
	if !ok {
		return ""
	}
	depth := 0
	for i, tk := range toks {
		switch tk.punct {
		case '(':
			depth++
		case ')':
			depth--
			if depth < 0 {
				return "an unbalanced ')' that closes the bounding wrapper"
			}
		case ';':
			if i != len(toks)-1 {
				return "a statement separator ';' in code"
			}
		}
		if tk.word == "" || i > 0 && toks[i-1].punct == '.' {
			continue
		}
		if roForbiddenKeywords[tk.word] || dialect == "sqlserver" && roSQLServerStatementKeywords[tk.word] {
			return "write/procedural keyword " + tk.word + " in code"
		}
	}
	if depth != 0 {
		return "unbalanced parentheses"
	}
	for _, tk := range toks {
		if tk.punct == '(' {
			continue
		}
		if tk.word != "SELECT" && tk.word != "WITH" {
			return "a statement that does not start with SELECT or WITH"
		}
		break
	}
	return ""
}

// TestRefLexCatchesNestedCommentDesync guards the reference itself: without
// nested-comment modelling the fuzz target could not detect that bypass.
func TestRefLexCatchesNestedCommentDesync(t *testing.T) {
	q := "SELECT 1 AS a /* /* */ ' */ AS a) x; DELETE FROM t; SELECT * FROM (SELECT 1 AS b --'"
	if v := refReadOnlyViolation(q, "sqlserver"); v == "" {
		t.Fatal("reference lexer missed the SQL Server nested-comment desync")
	}
	if v := refReadOnlyViolation("SELECT 'a; DELETE' FROM t -- ; DROP\n", "oracle"); v != "" {
		t.Fatalf("reference lexer flagged literal/comment content: %s", v)
	}
}
