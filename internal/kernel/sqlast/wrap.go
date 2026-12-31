package sqlast

import (
	"errors"
	"strings"
)

// WrapDerivedTable returns query wrapped as
//
//	SELECT * FROM (
//	<query>
//	) <alias><tail>
//
// where alias comes from DerivedTableAlias and tail is the outer WHERE and/or
// ORDER BY text (with its leading space). outerOrders reports whether tail
// ends in its own ORDER BY.
//
// SQL Server does not allow a CTE or a bare ORDER BY inside a derived table,
// so for that dialect a leading WITH list is hoisted in front of the outer
// SELECT, and a top-level ORDER BY without TOP or OFFSET is dropped when the
// outer query re-orders the rows, or else kept valid with OFFSET 0 ROWS. Query
// shapes that cannot be wrapped (FOR XML/JSON, OPTION) fail closed. Other
// dialects accept both inside a derived table and are wrapped as written.
func WrapDerivedTable(query, dialect, alias, tail string, outerOrders bool) (string, error) {
	if NormalizeDialect(dialect) != "sqlserver" {
		return "SELECT * FROM (\n" + query + "\n) " + alias + tail, nil
	}
	tokens, err := lexReadOnlyDialect(query, "sqlserver")
	if err != nil {
		return "", err
	}
	b := boundQuery{sql: query, tokens: tokens}
	first := 0
	for first < len(tokens) && tokens[first].kind == roTokLParen {
		first++
	}
	if first >= len(tokens) || !tokens[first].isKeyword("SELECT") && !tokens[first].isKeyword("WITH") {
		return "", errors.New("query wrapping requires a SELECT or WITH statement")
	}
	mainStart := 0
	if tokens[0].isKeyword("WITH") {
		next, cteErr := parseAndValidateCTE(tokens, 0, map[string]bool{})
		if cteErr != "" {
			return "", errors.New(cteErr)
		}
		mainStart = next
	}
	if mainStart >= len(tokens) {
		return "", errors.New("query wrapping found no main query after WITH")
	}
	for i := mainStart; i < len(tokens); i++ {
		t := tokens[i]
		if t.depth != 0 || t.kind == roTokDot {
			continue
		}
		if t.isKeyword("OPTION") || t.isKeyword("FOR") && (b.tok(i+1).isKeyword("XML") || b.tok(i+1).isKeyword("JSON") || b.tok(i+1).isKeyword("BROWSE")) {
			return "", errors.New("a query with FOR XML/JSON or OPTION cannot be wrapped as a derived table")
		}
	}
	start := tokens[mainStart].pos
	body := query[start:]
	if ob := b.topLevelOrderBy(mainStart); ob >= 0 && !b.orderByAllowedInDerivedTable(mainStart, ob) {
		if outerOrders {
			body = strings.TrimSpace(query[start:tokens[ob].pos])
		} else {
			body += "\nOFFSET 0 ROWS"
		}
	}
	return query[:start] + "SELECT * FROM (\n" + body + "\n) " + alias + tail, nil
}

// orderByAllowedInDerivedTable reports whether the top-level ORDER BY at ob
// already carries OFFSET, or belongs to a single SELECT with TOP, which SQL
// Server accepts inside a derived table.
func (b boundQuery) orderByAllowedInDerivedTable(mainStart, ob int) bool {
	if b.topLevel(ob, "OFFSET") >= 0 {
		return true
	}
	return !b.hasTopLevelSetOperator(mainStart) && b.topLevel(mainStart, "TOP") >= 0
}
