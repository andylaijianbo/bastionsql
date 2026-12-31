package sqlast

import (
	"errors"
	"fmt"
	"strconv"
	"sync"

	chparser "github.com/AfterShip/clickhouse-sql-parser/parser"
	"github.com/pingcap/tidb/pkg/parser"
	"github.com/pingcap/tidb/pkg/parser/ast"
)

// BoundRowLimit rewrites an analyzer-accepted read-only query so the engine
// returns at most limit rows while the query's own top-level ORDER BY stays in
// force. A derived-table wrapper may drop that ORDER BY (Trino, MySQL 8,
// StarRocks and ClickHouse do not have to honor it, SQL Server rejects it) and
// cannot hold a T-SQL CTE, so the limit goes on the query's own top level:
//
//   - Trino: append LIMIT, or tighten the trailing numeric LIMIT / FETCH FIRST
//     clause. Only a clause that ends the statement counts as a limit, so
//     non-reserved identifiers named limit or fetch are never rewritten.
//   - MySQL family and ClickHouse: append LIMIT when the parsed top-level query
//     has none. A query that keeps its own top-level LIMIT (or, on ClickHouse,
//     a set operation, TOP, SETTINGS or FORMAT clause), or that the parser
//     cannot read, is bounded as SELECT * FROM (...) AS bastion_bounded LIMIT n.
//   - SQL Server with a top-level ORDER BY: append OFFSET 0 ROWS FETCH NEXT n
//     ROWS ONLY, or tighten an existing numeric FETCH or TOP.
//   - SQL Server single SELECT without ORDER BY: inject or tighten TOP (n).
//   - SQL Server set operations or parenthesized queries without ORDER BY:
//     returned unchanged, because a derived table fails on unnamed or
//     duplicate column names (Msg 8155/8156).
//
// When a query is returned unchanged, or keeps a limit that cannot be
// tightened safely (a placeholder, PERCENT, WITH TIES), the caller must still
// cap rows client-side. Placeholders are never added or reordered.
//
// The query must be a single SELECT/WITH statement; anything else fails
// closed. Appended text starts on a new line so a trailing -- comment cannot
// swallow it.
func BoundRowLimit(sql, dialect string, limit int) (string, error) {
	norm := NormalizeDialect(dialect)
	switch norm {
	case "sqlserver", "trino", "mysql", "clickhouse":
	default:
		return "", fmt.Errorf("row-limit rewrite is not supported for dialect %q", dialect)
	}
	if limit <= 0 {
		return "", errors.New("row limit must be positive")
	}
	switch norm {
	case "mysql":
		return boundMySQL(sql, limit)
	case "clickhouse":
		return boundClickHouse(sql, limit)
	}
	tokens, err := lexReadOnlyDialect(sql, norm)
	if err != nil {
		return "", err
	}
	first := 0
	for first < len(tokens) && tokens[first].kind == roTokLParen {
		first++
	}
	if first >= len(tokens) || !tokens[first].isKeyword("SELECT") && !tokens[first].isKeyword("WITH") {
		return "", errors.New("row-limit rewrite requires a SELECT or WITH statement")
	}
	for _, t := range tokens {
		if t.kind == roTokSemi {
			return "", errors.New("row-limit rewrite requires a single statement without semicolons")
		}
	}
	b := boundQuery{sql: sql, tokens: tokens, limit: limit}
	if norm == "trino" {
		return b.trino(), nil
	}
	return b.sqlServer()
}

var mysqlBoundParsers = sync.Pool{New: func() any { return parser.New() }}

func appendLimit(sql string, limit int) string {
	return sql + "\nLIMIT " + strconv.Itoa(limit)
}

func derivedLimit(sql string, limit int) string {
	return fmt.Sprintf("SELECT * FROM (\n%s\n) AS bastion_bounded LIMIT %d", sql, limit)
}

// boundMySQL appends LIMIT to a MySQL-family query without a top-level LIMIT.
// SQL the TiDB parser cannot read (StarRocks extensions) keeps the
// derived-table bound; an inner LIMIT keeps its own ORDER BY there.
func boundMySQL(sql string, limit int) (string, error) {
	p := mysqlBoundParsers.Get().(*parser.Parser)
	stmts, _, err := p.Parse(sql, "", "")
	mysqlBoundParsers.Put(p)
	if err != nil {
		return derivedLimit(sql, limit), nil
	}
	if len(stmts) != 1 {
		return "", errors.New("row-limit rewrite requires a single statement")
	}
	switch s := stmts[0].(type) {
	case *ast.SelectStmt:
		if s.Limit == nil && s.LockInfo == nil && s.SelectIntoOpt == nil && !s.IsInBraces {
			return appendLimit(sql, limit), nil
		}
	case *ast.SetOprStmt:
		if s.Limit == nil && !s.IsInBraces {
			return appendLimit(sql, limit), nil
		}
	default:
		return "", errors.New("row-limit rewrite requires a SELECT or WITH statement")
	}
	return derivedLimit(sql, limit), nil
}

// boundClickHouse appends LIMIT to a single ClickHouse SELECT that has no
// LIMIT, TOP, SETTINGS, FORMAT or set operation. After a set operation a
// trailing LIMIT binds only the last branch, so those keep the derived table.
func boundClickHouse(sql string, limit int) (string, error) {
	stmts, err := chparser.NewParser(sql).ParseStmts()
	if err != nil {
		return derivedLimit(sql, limit), nil
	}
	if len(stmts) != 1 {
		return "", errors.New("row-limit rewrite requires a single statement")
	}
	q, ok := stmts[0].(*chparser.SelectQuery)
	if !ok {
		return "", errors.New("row-limit rewrite requires a SELECT or WITH statement")
	}
	if q.InnerQuery == nil && q.Union == nil && q.Except == nil && q.Intersect == nil && q.Top == nil &&
		q.Limit == nil && q.Settings == nil && q.Format == nil && q.IntoOutfile == nil {
		return appendLimit(sql, limit), nil
	}
	return derivedLimit(sql, limit), nil
}

type boundQuery struct {
	sql    string
	tokens []roToken
	limit  int
}

// topLevel returns the index of the first depth-0 keyword kw at or after from, or -1.
func (b boundQuery) topLevel(from int, kw string) int {
	for i := from; i < len(b.tokens); i++ {
		if b.tokens[i].depth == 0 && b.tokens[i].isKeyword(kw) {
			return i
		}
	}
	return -1
}

func (b boundQuery) topLevelOrderBy(from int) int {
	for i := from; i+1 < len(b.tokens); i++ {
		if b.tokens[i].depth == 0 && b.tokens[i].isKeyword("ORDER") && b.tokens[i+1].isKeyword("BY") {
			return i
		}
	}
	return -1
}

func (b boundQuery) hasTopLevelSetOperator(from int) bool {
	for i := from; i < len(b.tokens); i++ {
		if b.tokens[i].depth == 0 && isSetOperator(b.tokens[i]) {
			return true
		}
	}
	return false
}

func (b boundQuery) insertAt(pos int, text string) string {
	return b.sql[:pos] + text + b.sql[pos:]
}

// tightenNumber lowers the numeric literal token at idx to the limit, and
// reports whether the token was a plain integer that is now bounded.
func (b boundQuery) tightenNumber(idx int) (string, bool) {
	if idx < 0 || idx >= len(b.tokens) || b.tokens[idx].kind != roTokNumber {
		return b.sql, false
	}
	t := b.tokens[idx]
	n, err := strconv.Atoi(t.raw)
	if err != nil {
		return b.sql, false
	}
	if n <= b.limit {
		return b.sql, true
	}
	return b.sql[:t.pos] + strconv.Itoa(b.limit) + b.sql[t.end:], true
}

// tok returns the token at i, or the zero token when i is out of range.
func (b boundQuery) tok(i int) roToken {
	if i < 0 || i >= len(b.tokens) {
		return roToken{}
	}
	return b.tokens[i]
}

// clauseKeyword reports whether token i is the top-level keyword kw and not
// the column of a qualified name such as t.limit.
func (b boundQuery) clauseKeyword(i int, kw string) bool {
	t := b.tok(i)
	return t.depth == 0 && t.isKeyword(kw) && b.tok(i-1).kind != roTokDot
}

// trino bounds a Trino query. LIMIT and FETCH always end a Trino query, so a
// clause only counts when it runs to the last token.
func (b boundQuery) trino() string {
	last := len(b.tokens) - 1
	if b.clauseKeyword(last-1, "LIMIT") {
		switch t := b.tokens[last]; {
		case t.isKeyword("ALL"):
			return b.sql[:t.pos] + strconv.Itoa(b.limit) + b.sql[t.end:]
		case t.kind == roTokNumber:
			out, _ := b.tightenNumber(last)
			return out
		case t.kind == roTokQuestion:
			return b.sql
		}
	}
	if fetch, count, ties := b.trailingFetch(); fetch >= 0 {
		// FETCH FIRST ROW ONLY, a placeholder count and WITH TIES stay as they
		// are: a LIMIT after FETCH is a syntax error.
		if count >= 0 && !ties {
			out, _ := b.tightenNumber(count)
			return out
		}
		return b.sql
	}
	return appendLimit(b.sql, b.limit)
}

// trailingFetch matches FETCH {FIRST|NEXT} [count] {ROW|ROWS} {ONLY|WITH TIES}
// ending the statement. It returns the FETCH index (-1 when there is none),
// the count index (-1 when absent) and whether the clause ends WITH TIES.
func (b boundQuery) trailingFetch() (fetch, count int, ties bool) {
	i := len(b.tokens) - 1
	switch {
	case b.clauseKeyword(i, "TIES") && b.clauseKeyword(i-1, "WITH"):
		ties, i = true, i-2
	case b.clauseKeyword(i, "ONLY"):
		i--
	default:
		return -1, -1, false
	}
	if !b.clauseKeyword(i, "ROW") && !b.clauseKeyword(i, "ROWS") {
		return -1, -1, false
	}
	i--
	count = -1
	if t := b.tok(i); t.depth == 0 && (t.kind == roTokNumber || t.kind == roTokQuestion) {
		count, i = i, i-1
	}
	if !b.clauseKeyword(i, "FIRST") && !b.clauseKeyword(i, "NEXT") || !b.clauseKeyword(i-1, "FETCH") {
		return -1, -1, false
	}
	return i - 1, count, ties
}

func (b boundQuery) sqlServer() (string, error) {
	mainStart := 0
	if b.tokens[0].isKeyword("WITH") {
		next, cteErr := parseAndValidateCTE(b.tokens, 0, map[string]bool{})
		if cteErr != "" {
			return "", errors.New(cteErr)
		}
		mainStart = next
	}
	if mainStart >= len(b.tokens) {
		return "", errors.New("row-limit rewrite found no main query after WITH")
	}
	if ob := b.topLevelOrderBy(mainStart); ob >= 0 {
		return b.sqlServerOrdered(mainStart, ob), nil
	}
	// FOR XML/JSON and OPTION (...) are only valid at the top level, so neither
	// a derived table nor OFFSET/FETCH without ORDER BY can bound them.
	if b.topLevel(mainStart, "FOR") >= 0 || b.topLevel(mainStart, "OPTION") >= 0 {
		return b.sql, nil
	}
	if !b.hasTopLevelSetOperator(mainStart) && b.tokens[mainStart].isKeyword("SELECT") {
		return b.sqlServerTop(mainStart), nil
	}
	// A set operation (or parenthesized query) without ORDER BY has no top
	// level to bound, and a derived table fails on unnamed or duplicate
	// columns (SELECT COUNT(*) ... UNION ALL ...). The caller caps rows.
	return b.sql, nil
}

// sqlServerOrdered bounds a query with a top-level ORDER BY.
func (b boundQuery) sqlServerOrdered(mainStart, orderBy int) string {
	if off := b.topLevel(orderBy, "OFFSET"); off >= 0 {
		// OFFSET n ROWS FETCH {FIRST|NEXT} n {ROW|ROWS} ONLY
		if fetch := b.topLevel(off, "FETCH"); fetch >= 0 {
			out, _ := b.tightenNumber(fetch + 2)
			return out
		}
		return b.sql
	}
	// TOP and OFFSET cannot be combined; tighten TOP in a single SELECT instead.
	for i := mainStart; i < len(b.tokens); i++ {
		if b.tokens[i].depth == 0 && b.tokens[i].isKeyword("TOP") {
			if b.hasTopLevelSetOperator(mainStart) {
				return b.sql
			}
			return b.tightenTop(i)
		}
	}
	text := fmt.Sprintf("\nOFFSET 0 ROWS FETCH NEXT %d ROWS ONLY", b.limit)
	for i := orderBy; i < len(b.tokens); i++ {
		t := b.tokens[i]
		if t.depth == 0 && (t.isKeyword("FOR") || t.isKeyword("OPTION")) {
			return b.insertAt(t.pos, text+"\n")
		}
	}
	return b.sql + text
}

// sqlServerTop injects TOP (n) into a single SELECT, or tightens its TOP.
func (b boundQuery) sqlServerTop(selectIdx int) string {
	i := selectIdx + 1
	if i < len(b.tokens) && (b.tokens[i].isKeyword("ALL") || b.tokens[i].isKeyword("DISTINCT")) {
		i++
	}
	if i < len(b.tokens) && b.tokens[i].isKeyword("TOP") {
		return b.tightenTop(i)
	}
	return b.insertAt(b.tokens[i-1].end, fmt.Sprintf(" TOP (%d)", b.limit))
}

// tightenTop lowers TOP n / TOP (n) to the limit unless it uses PERCENT or
// WITH TIES or a non-literal expression, which are left unchanged.
func (b boundQuery) tightenTop(topIdx int) string {
	num, after := topIdx+1, topIdx+2
	if num < len(b.tokens) && b.tokens[num].kind == roTokLParen {
		if b.tokens[num].close != num+2 {
			return b.sql
		}
		num, after = num+1, num+3
	}
	if after < len(b.tokens) && (b.tokens[after].isKeyword("PERCENT") ||
		b.tokens[after].isKeyword("WITH") && after+1 < len(b.tokens) && b.tokens[after+1].isKeyword("TIES")) {
		return b.sql
	}
	out, _ := b.tightenNumber(num)
	return out
}
