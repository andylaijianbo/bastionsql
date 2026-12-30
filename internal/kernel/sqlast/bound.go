package sqlast

import (
	"errors"
	"fmt"
	"strconv"
)

// BoundRowLimit rewrites an analyzer-accepted SQL Server or Trino read-only
// query so the engine returns at most limit rows, without wrapping it in a
// derived table. A derived table drops the query's ORDER BY (Trino ignores it,
// SQL Server rejects it) and cannot hold a T-SQL CTE, so the limit is applied
// to the query's own top level instead:
//
//   - Trino: append LIMIT, or tighten an existing numeric LIMIT / FETCH FIRST.
//   - SQL Server with a top-level ORDER BY: append OFFSET 0 ROWS FETCH NEXT n
//     ROWS ONLY, or tighten an existing numeric FETCH or TOP.
//   - SQL Server single SELECT without ORDER BY: inject or tighten TOP (n).
//   - SQL Server set operations without ORDER BY: wrap the query (after any
//     CTE list) in SELECT TOP (n) * FROM (...) AS bastion_bounded.
//
// When a query already carries its own limit that cannot be tightened safely
// (a placeholder, PERCENT, WITH TIES), it is returned unchanged and the caller
// must still cap rows client-side. Placeholders are never added or reordered.
//
// The query is re-lexed with the analyzer's tokenizer and must be a single
// SELECT/WITH statement; anything else fails closed. Appended text starts on a
// new line so a trailing -- comment cannot swallow it.
func BoundRowLimit(sql, dialect string, limit int) (string, error) {
	norm := NormalizeDialect(dialect)
	if norm != "sqlserver" && norm != "trino" {
		return "", fmt.Errorf("row-limit rewrite is not supported for dialect %q", dialect)
	}
	if limit <= 0 {
		return "", errors.New("row limit must be positive")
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

func (b boundQuery) trino() string {
	if i := b.topLevel(0, "LIMIT"); i >= 0 && i+1 < len(b.tokens) {
		next := b.tokens[i+1]
		if next.isKeyword("ALL") {
			return b.sql[:next.pos] + strconv.Itoa(b.limit) + b.sql[next.end:]
		}
		out, _ := b.tightenNumber(i + 1)
		return out
	}
	if i := b.topLevel(0, "FETCH"); i >= 0 {
		// FETCH {FIRST|NEXT} [n] {ROW|ROWS} {ONLY|WITH TIES}
		if i+2 < len(b.tokens) && b.tokens[i+2].kind == roTokNumber && !b.topLevelWithTies(i) {
			out, _ := b.tightenNumber(i + 2)
			return out
		}
		return b.sql
	}
	return b.sql + "\nLIMIT " + strconv.Itoa(b.limit)
}

func (b boundQuery) topLevelWithTies(from int) bool {
	for i := from; i+1 < len(b.tokens); i++ {
		if b.tokens[i].depth == 0 && b.tokens[i].isKeyword("WITH") && b.tokens[i+1].isKeyword("TIES") {
			return true
		}
	}
	return false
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
	// A set operation (or parenthesized query) without ORDER BY: bound it as a
	// derived table, which is valid once any CTE list stays in front.
	start := b.tokens[mainStart].pos
	return b.sql[:start] + fmt.Sprintf("SELECT TOP (%d) * FROM (\n", b.limit) + b.sql[start:] + "\n) AS bastion_bounded", nil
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
