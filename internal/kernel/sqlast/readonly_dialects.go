package sqlast

import (
	"fmt"
	"strings"
)

type roTokKind uint8

const (
	roTokIdent roTokKind = iota + 1
	roTokString
	roTokNumber
	roTokLParen
	roTokRParen
	roTokLBracket
	roTokRBracket
	roTokDot
	roTokComma
	roTokSemi
	roTokStar
	roTokArrow
	roTokColon
	roTokQuestion
	roTokOp
)

type roToken struct {
	kind   roTokKind
	raw    string
	upper  string
	quoted bool
	depth  int
	close  int // matching close index for '(' or '['
	pos    int // byte offset of the token in the SQL text
	end    int // byte offset just past the token
}

var roForbiddenKeywords = map[string]bool{
	"INSERT":   true,
	"UPDATE":   true,
	"DELETE":   true,
	"MERGE":    true,
	"CREATE":   true,
	"ALTER":    true,
	"DROP":     true,
	"TRUNCATE": true,
	"EXEC":     true,
	"EXECUTE":  true,
	"CALL":     true,
	"GRANT":    true,
	"REVOKE":   true,
	"COPY":     true,
	"DO":       true,
	"SET":      true,
	"BEGIN":    true,
	"COMMIT":   true,
	"ROLLBACK": true,
}

// roSQLServerStatementKeywords are reserved T-SQL words that only begin a
// statement. T-SQL does not require ';' between statements, so "SELECT 1
// SHUTDOWN" is a two-statement batch. None of these can appear unquoted in a
// single SELECT.
var roSQLServerStatementKeywords = map[string]bool{
	"BACKUP":      true,
	"BREAK":       true,
	"CHECKPOINT":  true,
	"CLOSE":       true,
	"CONTINUE":    true,
	"DBCC":        true,
	"DEALLOCATE":  true,
	"DECLARE":     true,
	"DENY":        true,
	"GOTO":        true,
	"IF":          true,
	"KILL":        true,
	"OPEN":        true,
	"PRINT":       true,
	"RAISERROR":   true,
	"READTEXT":    true,
	"RECONFIGURE": true,
	"RESTORE":     true,
	"RETURN":      true,
	"REVERT":      true,
	"SETUSER":     true,
	"SHUTDOWN":    true,
	"UPDATETEXT":  true,
	"WAITFOR":     true,
	"WHILE":       true,
	"WRITETEXT":   true,
}

var roSQLServerLockHints = map[string]bool{
	"UPDLOCK":  true,
	"HOLDLOCK": true,
	"XLOCK":    true,
	"TABLOCKX": true,
	"ROWLOCK":  true,
	"PAGLOCK":  true,
	// Shared locks held for the statement or transaction can block writers.
	"TABLOCK":        true,
	"SERIALIZABLE":   true,
	"REPEATABLEREAD": true,
}

var roSQLServerReadHints = map[string]bool{
	"NOLOCK":                   true,
	"READUNCOMMITTED":          true,
	"READCOMMITTED":            true,
	"READCOMMITTEDLOCK":        true,
	"READPAST":                 true,
	"NOEXPAND":                 true,
	"FORCESEEK":                true,
	"FORCESCAN":                true,
	"NOWAIT":                   true,
	"INDEX":                    true,
	"SNAPSHOT":                 true,
	"SPATIAL_WINDOW_MAX_CELLS": true,
	"KEEPIDENTITY":             true,
	"KEEPDEFAULTS":             true,
	"FASTFIRSTROW":             true,
	"IGNORE_CONSTRAINTS":       true,
	"IGNORE_TRIGGERS":          true,
}

var roSQLServerSystemSchemas = map[string]bool{
	"sys":    true,
	"master": true,
	"msdb":   true,
	"tempdb": true,
}

var roFromClauseFunctions = map[string]bool{
	"EXTRACT":   true,
	"TRIM":      true,
	"SUBSTRING": true,
	"OVERLAY":   true,
	"POSITION":  true,
}

var roFromTerminators = map[string]bool{
	"WHERE":     true,
	"GROUP":     true,
	"HAVING":    true,
	"ORDER":     true,
	"UNION":     true,
	"INTERSECT": true,
	"EXCEPT":    true,
	"MINUS":     true,
	"FETCH":     true,
	"OFFSET":    true,
	"LIMIT":     true,
	"CONNECT":   true,
	"START":     true,
	"WINDOW":    true,
	"SET":       true,
	"FOR":       true,
	"OPTION":    true,
	"INTO":      true,
	"VALUES":    true,
	"QUALIFY":   true,
}

func (a *Analyzer) analyzeReadOnlyDialect(rawSQL, dialect string) Analysis {
	driverSQL, _, bindings, err := scanAndRewrite(rawSQL, dialect, false)
	if err != nil {
		return Analysis{Error: err.Error()}
	}
	tokens, err := lexReadOnlyDialect(rawSQL, dialect)
	if err != nil {
		return Analysis{Error: err.Error()}
	}
	if len(tokens) == 0 {
		return Analysis{Error: "SQL statement is empty"}
	}

	// Single statement only: allow at most one trailing semicolon.
	for i, tok := range tokens {
		if tok.kind == roTokSemi {
			if i != len(tokens)-1 {
				return Analysis{
					IsMultiple: true,
					DriverSQL:  driverSQL,
					Bindings:   bindings,
					Error:      "Multiple SQL statements are not permitted",
				}
			}
			tokens = tokens[:len(tokens)-1]
		}
	}
	if len(tokens) == 0 {
		return Analysis{Error: "SQL statement is empty"}
	}

	// Top-level statement must start with SELECT or WITH (optionally parenthesized).
	topStart := 0
	for topStart < len(tokens) && tokens[topStart].kind == roTokLParen {
		topStart++
	}
	if topStart >= len(tokens) || !tokens[topStart].isKeyword("SELECT") && !tokens[topStart].isKeyword("WITH") {
		stmtType := "OTHER"
		if topStart < len(tokens) && tokens[topStart].kind == roTokIdent && !tokens[topStart].quoted {
			stmtType = tokens[topStart].upper
		}
		return Analysis{
			StatementType: stmtType,
			DriverSQL:     driverSQL,
			Bindings:      bindings,
			Error:         fmt.Sprintf("Statement type %q is not permitted for read-only execution", stmtType),
		}
	}
	topDepth := tokens[topStart].depth

	// Scan tokens for structural violations, locking clauses, SELECT ... INTO,
	// CTE bodies, table references, and side-effect function calls.
	cteNames := map[string]bool{}
	tableSet := map[string]bool{}
	sideEffectSet := map[string]bool{}
	hasWhere := false
	isSQLServer := dialect == "sqlserver"

	// Track enclosing parens belonging to EXTRACT/TRIM/SUBSTRING/OVERLAY/POSITION.
	ignoreFromAtClose := map[int]bool{}

	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]

		// Validate SELECT ... INTO at this query's own paren depth.
		if tok.isKeyword("SELECT") {
			if hasSelectInto(tokens, i) {
				return Analysis{
					HasSelectInto: true,
					DriverSQL:     driverSQL,
					Bindings:      bindings,
					Error:         "SELECT ... INTO is not permitted",
				}
			}
		}

		// Track top-level WHERE.
		if tok.isKeyword("WHERE") && tok.depth == topDepth {
			hasWhere = true
		}

		// Validate locking clauses (FOR UPDATE / FOR SHARE / FOR KEY / FOR NO KEY UPDATE).
		if tok.isKeyword("FOR") && isRowLockingClause(tokens, i) {
			return Analysis{
				HasLockingClause: true,
				DriverSQL:        driverSQL,
				Bindings:         bindings,
				Error:            "Row-locking clauses (FOR UPDATE / FOR SHARE) are not permitted in read-only SQL",
			}
		}

		// Validate CTE headers and bodies when WITH starts a query.
		if tok.isKeyword("WITH") {
			if i+1 < len(tokens) && tokens[i+1].kind == roTokLParen {
				if isSQLServer {
					if badHint := checkSQLServerTableHints(tokens, i+1); badHint != "" {
						return Analysis{
							HasLockingClause: true,
							DriverSQL:        driverSQL,
							Bindings:         bindings,
							Error:            fmt.Sprintf("SQL Server locking table hint %s is not permitted in read-only SQL", badHint),
						}
					}
				}
			} else if isCTEStart(tokens, i) {
				nextIdx, cteErr := parseAndValidateCTE(tokens, i, cteNames)
				if cteErr != "" {
					isModCTE := strings.Contains(cteErr, "Data-modifying CTE")
					return Analysis{
						HasDataModifyingCTE: isModCTE,
						DriverSQL:           driverSQL,
						Bindings:            bindings,
						Error:               cteErr,
					}
				}
				// Continue scanning inside CTE bodies and main query.
				_ = nextIdx
			}
		}

		// Oracle uses '@' only for database links (table@remote), which would
		// route the query to another database outside the governed datasource.
		if dialect == "oracle" && tok.kind == roTokOp && tok.raw == "@" {
			return Analysis{
				DriverSQL: driverSQL,
				Bindings:  bindings,
				Error:     "Oracle database links (@dblink) are not permitted in consumer SQL",
			}
		}

		// Reject DML/DDL/procedural keywords anywhere in unquoted, non-dotted code tokens.
		if tok.kind == roTokIdent && !tok.quoted && (i == 0 || tokens[i-1].kind != roTokDot) {
			if roForbiddenKeywords[tok.upper] || isSQLServer && roSQLServerStatementKeywords[tok.upper] {
				return Analysis{
					StatementType: tok.upper,
					DriverSQL:     driverSQL,
					Bindings:      bindings,
					Error:         fmt.Sprintf("Keyword %q is not permitted in read-only SQL", tok.upper),
				}
			}
		}

		// Validate set-operator branches start with SELECT or WITH (when parenthesized).
		if isSetOperator(tok) {
			branchIdx := i + 1
			if branchIdx < len(tokens) && (tokens[branchIdx].isKeyword("ALL") || tokens[branchIdx].isKeyword("DISTINCT")) {
				branchIdx++
			}
			for branchIdx < len(tokens) && tokens[branchIdx].kind == roTokLParen {
				branchIdx++
			}
			if branchIdx >= len(tokens) || (!tokens[branchIdx].isKeyword("SELECT") && !tokens[branchIdx].isKeyword("WITH")) {
				return Analysis{
					DriverSQL: driverSQL,
					Bindings:  bindings,
					Error:     "Set-operator branch must be a SELECT statement",
				}
			}
		}

		// Track EXTRACT(...)/TRIM(...)/SUBSTRING(...)/OVERLAY(...)/POSITION(...)
		// so internal FROM keywords are not misread as table references.
		if tok.kind == roTokIdent && !tok.quoted && i+1 < len(tokens) && tokens[i+1].kind == roTokLParen {
			if roFromClauseFunctions[tok.upper] {
				ignoreFromAtClose[tokens[i+1].close] = true
			}
		}

		// Sequence advances write state: Oracle seq.NEXTVAL and SQL Server
		// NEXT VALUE FOR seq.
		if dialect == "oracle" && tok.isKeyword("NEXTVAL") && i > 0 && tokens[i-1].kind == roTokDot {
			sideEffectSet["nextval"] = true
		}
		if isSQLServer && tok.isKeyword("NEXT") && i+2 < len(tokens) && tokens[i+1].isKeyword("VALUE") && tokens[i+2].isKeyword("FOR") {
			sideEffectSet["next value for"] = true
		}

		// Extract function calls: ident(...) and schema.ident(...) / catalog.schema.ident(...)
		if tok.kind == roTokIdent && (i == 0 || tokens[i-1].kind != roTokDot) {
			parts, endIdx := readDottedIdent(tokens, i)
			if endIdx+1 < len(tokens) && tokens[endIdx+1].kind == roTokLParen {
				fullName := strings.Join(parts, ".")
				if isBlockedDialectFunc(dialect, parts, fullName) {
					sideEffectSet[strings.ToLower(fullName)] = true
				}
			}
		}

		// Extract table references after FROM, JOIN, APPLY.
		if tok.isKeyword("FROM") && !isIgnoredFrom(tokens, i, ignoreFromAtClose) {
			if badHint := extractFromTables(tokens, i+1, isSQLServer, tableSet); badHint != "" {
				return Analysis{
					HasLockingClause: true,
					DriverSQL:        driverSQL,
					Bindings:         bindings,
					Error:            fmt.Sprintf("SQL Server locking table hint %s is not permitted in read-only SQL", badHint),
				}
			}
		} else if tok.isKeyword("JOIN") || tok.isKeyword("APPLY") {
			next, added := extractSingleTable(tokens, i+1, isSQLServer, tableSet)
			if isSQLServer {
				var badHint string
				if added {
					badHint = checkSQLServerBareTableHint(tokens, next, tokens[i].depth)
				} else if next < len(tokens) && tokens[next].kind == roTokLParen && tokens[next].depth == tokens[i].depth {
					badHint = checkSQLServerTableHints(tokens, next)
				}
				if badHint != "" {
					return Analysis{
						HasLockingClause: true,
						DriverSQL:        driverSQL,
						Bindings:         bindings,
						Error:            fmt.Sprintf("SQL Server locking table hint %s is not permitted in read-only SQL", badHint),
					}
				}
			}
		}
	}

	if len(sideEffectSet) > 0 {
		funcs := sortedKeys(sideEffectSet)
		return Analysis{
			SideEffectFunctions: funcs,
			DriverSQL:           driverSQL,
			Bindings:            bindings,
			Error:               fmt.Sprintf("Side-effect functions (%s) are not permitted", strings.Join(funcs, ", ")),
		}
	}

	// Block dialect-specific system catalogs, schemas, and dictionary views on
	// every extracted reference BEFORE stripping CTE names, so CTE stripping can
	// never hide a blocked system object.
	rawTables := sortedKeys(tableSet)
	for _, table := range rawTables {
		if msg := checkBlockedDialectTable(dialect, table); msg != "" {
			return Analysis{
				DriverSQL: driverSQL,
				Bindings:  bindings,
				Tables:    rawTables,
				Error:     msg,
			}
		}
	}

	stripCTEs(tableSet, cteNames)
	tables := sortedKeys(tableSet)

	res := Analysis{
		IsValid:       true,
		IsReadOnly:    true,
		StatementType: "SELECT",
		DriverSQL:     driverSQL,
		Bindings:      bindings,
		Tables:        tables,
		HasWhere:      hasWhere,
	}
	res.sources.complex = true
	for _, name := range tables {
		schema, table := splitRelationName(name)
		res.sources.relations = append(res.sources.relations, relationName{schema: schema, table: table})
	}
	return res
}

func (t roToken) isKeyword(kw string) bool {
	return t.kind == roTokIdent && !t.quoted && t.upper == kw
}

func isSetOperator(t roToken) bool {
	return t.isKeyword("UNION") || t.isKeyword("INTERSECT") || t.isKeyword("EXCEPT") || t.isKeyword("MINUS")
}

func isRowLockingClause(tokens []roToken, i int) bool {
	if i+1 >= len(tokens) {
		return false
	}
	next := tokens[i+1]
	if next.isKeyword("UPDATE") || next.isKeyword("SHARE") {
		return true
	}
	if next.isKeyword("KEY") && i+2 < len(tokens) && tokens[i+2].isKeyword("SHARE") {
		return true
	}
	if next.isKeyword("NO") && i+3 < len(tokens) && tokens[i+2].isKeyword("KEY") && tokens[i+3].isKeyword("UPDATE") {
		return true
	}
	return false
}

func hasSelectInto(tokens []roToken, selectIdx int) bool {
	depth := tokens[selectIdx].depth
	for j := selectIdx + 1; j < len(tokens); j++ {
		t := tokens[j]
		if t.depth < depth {
			break
		}
		if t.depth > depth {
			continue
		}
		// A later SELECT at this depth runs its own check, so stopping there keeps
		// the scan linear on inputs like "SELECT SELECT SELECT ...".
		if t.isKeyword("FROM") || t.isKeyword("SELECT") || isSetOperator(t) || t.kind == roTokSemi {
			break
		}
		if t.isKeyword("INTO") && (tokens[j-1].kind != roTokDot) {
			return true
		}
	}
	return false
}

func checkSQLServerTableHints(tokens []roToken, lparenIdx int) string {
	closeIdx := tokens[lparenIdx].close
	for j := lparenIdx + 1; j < closeIdx; j++ {
		t := tokens[j]
		if t.kind == roTokIdent && !t.quoted && roSQLServerLockHints[t.upper] {
			return t.upper
		}
	}
	return ""
}

func isCTEStart(tokens []roToken, i int) bool {
	if i == 0 {
		return true
	}
	prev := tokens[i-1]
	if prev.kind == roTokLParen {
		return true
	}
	// Exclude Oracle START WITH, Trino UNNEST ... WITH ORDINALITY,
	// FETCH ... WITH TIES, and TIMESTAMP WITH TIME ZONE.
	if prev.isKeyword("START") {
		return false
	}
	if i+1 < len(tokens) {
		next := tokens[i+1]
		if next.isKeyword("ORDINALITY") || next.isKeyword("TIES") || next.isKeyword("TIME") || next.isKeyword("LOCAL") {
			return false
		}
	}
	return false
}

func parseAndValidateCTE(tokens []roToken, withIdx int, cteNames map[string]bool) (int, string) {
	j := withIdx + 1
	if j < len(tokens) && tokens[j].isKeyword("RECURSIVE") {
		j++
	}
	for {
		if j >= len(tokens) || tokens[j].kind != roTokIdent {
			return j, "Malformed WITH CTE clause: expected CTE name"
		}
		cteNames[strings.ToLower(tokens[j].raw)] = true
		j++
		// Optional column alias list: cte(a, b)
		if j < len(tokens) && tokens[j].kind == roTokLParen {
			j = tokens[j].close + 1
		}
		if j >= len(tokens) || !tokens[j].isKeyword("AS") {
			return j, "Malformed WITH CTE clause: expected AS"
		}
		j++
		// Optional MATERIALIZED / NOT MATERIALIZED
		if j < len(tokens) && tokens[j].isKeyword("NOT") {
			j++
		}
		if j < len(tokens) && tokens[j].isKeyword("MATERIALIZED") {
			j++
		}
		if j >= len(tokens) || tokens[j].kind != roTokLParen {
			return j, "Malformed WITH CTE clause: expected parenthesized SELECT body"
		}
		bodyStart := j + 1
		for bodyStart < tokens[j].close && tokens[bodyStart].kind == roTokLParen {
			bodyStart++
		}
		if bodyStart >= tokens[j].close || (!tokens[bodyStart].isKeyword("SELECT") && !tokens[bodyStart].isKeyword("WITH")) {
			return j, "Data-modifying CTEs are not permitted in read-only SQL"
		}
		j = tokens[j].close + 1
		if j < len(tokens) && tokens[j].kind == roTokComma {
			j++
			continue
		}
		break
	}
	mainStart := j
	for mainStart < len(tokens) && tokens[mainStart].kind == roTokLParen {
		mainStart++
	}
	if mainStart >= len(tokens) || (!tokens[mainStart].isKeyword("SELECT") && !tokens[mainStart].isKeyword("WITH")) {
		return j, "Main query after WITH CTE must be a SELECT statement"
	}
	return j, ""
}

func isIgnoredFrom(tokens []roToken, fromIdx int, ignoreFromAtClose map[int]bool) bool {
	if fromIdx > 0 && tokens[fromIdx-1].isKeyword("DISTINCT") {
		return true
	}
	if len(ignoreFromAtClose) == 0 {
		return false
	}
	// Walk forward at the same depth to see if our enclosing ')' is in ignoreFromAtClose.
	depth := tokens[fromIdx].depth
	if depth == 0 {
		return false
	}
	for j := fromIdx + 1; j < len(tokens); j++ {
		if tokens[j].kind == roTokRParen && tokens[j].depth == depth-1 {
			return ignoreFromAtClose[j]
		}
	}
	return false
}

func isFromClauseBoundary(t roToken) bool {
	if t.quoted {
		return false
	}
	return t.isKeyword("JOIN") || t.isKeyword("APPLY") || t.isKeyword("CROSS") ||
		t.isKeyword("INNER") || t.isKeyword("LEFT") || t.isKeyword("RIGHT") || t.isKeyword("FULL") ||
		t.isKeyword("OUTER") || t.isKeyword("NATURAL") || t.isKeyword("ON") || t.isKeyword("USING") ||
		roFromTerminators[t.upper]
}

func isSQLServerTableHintList(tokens []roToken, lparenIdx int) bool {
	closeIdx := tokens[lparenIdx].close
	depth := tokens[lparenIdx].depth + 1
	sawIdent := false
	expectHint := true
	for j := lparenIdx + 1; j < closeIdx; j++ {
		t := tokens[j]
		if t.depth > depth {
			continue
		}
		if t.kind == roTokComma {
			expectHint = true
			continue
		}
		if t.kind == roTokLParen {
			j = t.close
			continue
		}
		if expectHint {
			if t.kind != roTokIdent || t.quoted || (!roSQLServerReadHints[t.upper] && !roSQLServerLockHints[t.upper]) {
				return false
			}
			sawIdent = true
			expectHint = false
		}
	}
	return sawIdent
}

func checkSQLServerBareTableHint(tokens []roToken, start, depth int) string {
	j := start
	if j < len(tokens) && tokens[j].isKeyword("AS") {
		j++
	}
	if j < len(tokens) && tokens[j].kind == roTokIdent &&
		(tokens[j].quoted || (!isFromClauseBoundary(tokens[j]) && !tokens[j].isKeyword("WITH"))) {
		j++
	}
	if j < len(tokens) && tokens[j].kind == roTokLParen && tokens[j].depth == depth {
		return checkSQLServerTableHints(tokens, j)
	}
	return ""
}

func extractFromTables(tokens []roToken, start int, isSQLServer bool, tableSet map[string]bool) string {
	if start >= len(tokens) {
		return ""
	}
	depth := tokens[start].depth
	j := start
	for j < len(tokens) {
		if tokens[j].kind == roTokLParen && tokens[j].depth == depth {
			// Skip derived subquery body here; inner FROM clauses are scanned by the main loop.
			j = tokens[j].close + 1
		} else {
			next, added := extractSingleTable(tokens, j, isSQLServer, tableSet)
			if next == j {
				break
			}
			if isSQLServer {
				var badHint string
				if added {
					badHint = checkSQLServerBareTableHint(tokens, next, depth)
				} else if next < len(tokens) && tokens[next].kind == roTokLParen && tokens[next].depth == depth {
					badHint = checkSQLServerTableHints(tokens, next)
				}
				if badHint != "" {
					return badHint
				}
			}
			j = next
		}
		// Skip optional table alias, column list, SQL Server WITH (...), Oracle (+), etc.
		for j < len(tokens) && tokens[j].depth >= depth {
			t := tokens[j]
			if t.kind == roTokComma && t.depth == depth {
				j++
				break
			}
			if t.kind == roTokLParen {
				j = t.close + 1
				continue
			}
			if t.depth == depth && isFromClauseBoundary(t) {
				return ""
			}
			if t.kind == roTokSemi || t.kind == roTokRParen {
				return ""
			}
			j++
		}
		if j >= len(tokens) || tokens[j].depth < depth {
			return ""
		}
		// If we did not break on a comma, stop.
		if tokens[j-1].kind != roTokComma {
			return ""
		}
	}
	return ""
}

func extractSingleTable(tokens []roToken, start int, isSQLServer bool, tableSet map[string]bool) (int, bool) {
	if start >= len(tokens) {
		return start, false
	}
	t := tokens[start]
	// Ignore derived subqueries FROM ( ... ). Inner FROM clauses are scanned by the main loop.
	if t.kind == roTokLParen {
		return start, false
	}
	// Ignore Trino LATERAL (...) / TABLE (...) / UNNEST (...).
	if t.isKeyword("LATERAL") {
		return extractSingleTable(tokens, start+1, isSQLServer, tableSet)
	}
	if t.kind != roTokIdent {
		return start, false
	}
	parts, endIdx := readDottedIdent(tokens, start)
	// Ignore table functions like UNNEST(...) or tvf(...); side-effect checks already inspect them.
	// Exception: in SQL Server, legacy bare table hints like [sys].[objects] (NOLOCK) follow
	// a real table name directly with '(' and must still be extracted for system-table checks.
	if endIdx+1 < len(tokens) && tokens[endIdx+1].kind == roTokLParen {
		if isSQLServer && isSQLServerTableHintList(tokens, endIdx+1) {
			tableSet[strings.Join(parts, ".")] = true
			return endIdx + 1, true
		}
		if strings.EqualFold(parts[0], "UNNEST") && len(parts) == 1 {
			return endIdx + 1, false
		}
		return endIdx + 1, false
	}
	// Skip non-table keywords (e.g. ONLY in some dialects).
	if len(parts) == 1 && !t.quoted && (t.isKeyword("ONLY") || t.isKeyword("TABLE")) {
		return extractSingleTable(tokens, endIdx+1, isSQLServer, tableSet)
	}
	tableSet[strings.Join(parts, ".")] = true
	return endIdx + 1, true
}

func readDottedIdent(tokens []roToken, start int) ([]string, int) {
	parts := []string{tokens[start].raw}
	end := start
	for end+1 < len(tokens) && tokens[end+1].kind == roTokDot {
		end++ // consume '.'
		// Handle SQL Server omitted schema syntax such as master..sysobjects.
		if end+1 < len(tokens) && tokens[end+1].kind == roTokDot {
			parts = append(parts, "")
			continue
		}
		if end+1 < len(tokens) && tokens[end+1].kind == roTokIdent {
			end++
			parts = append(parts, tokens[end].raw)
			continue
		}
		break
	}
	return parts, end
}

func isBlockedDialectFunc(dialect string, parts []string, fullName string) bool {
	if isSideEffectFuncName(fullName) {
		return true
	}
	last := strings.ToLower(parts[len(parts)-1])
	switch dialect {
	case "sqlserver":
		switch last {
		case "openrowset", "openquery", "opendatasource", "sp_executesql":
			return true
		}
		if strings.HasPrefix(last, "xp_") || strings.HasPrefix(last, "sp_oa") {
			return true
		}
		// Functions/TVFs in sys or master (e.g. sys.dm_exec_sql_text) read system
		// state and bypass FROM table-reference extraction.
		if len(parts) >= 2 {
			first := strings.ToLower(parts[0])
			if first == "sys" || first == "master" {
				return true
			}
		}
	case "oracle":
		for _, p := range parts {
			lp := strings.ToLower(p)
			if strings.HasPrefix(lp, "utl_") || strings.HasPrefix(lp, "dbms_") {
				return true
			}
		}
	case "trino":
		// Pass-through table functions (TABLE(catalog.system.query(query => '...')))
		// send raw SQL to the connector, bypassing this analyzer entirely. Every
		// connector-scoped "system" schema hosts procedures and table functions, so
		// any qualified call through it is rejected; builtin aliases are rare.
		if last == "query" || last == "raw_query" {
			return true
		}
		for _, p := range parts[:len(parts)-1] {
			if strings.EqualFold(p, "system") {
				return true
			}
		}
	}
	return false
}

func checkBlockedDialectTable(dialect, table string) string {
	lower := strings.ToLower(table)
	parts := strings.Split(lower, ".")
	first := parts[0]
	last := parts[len(parts)-1]
	switch dialect {
	case "sqlserver":
		// server.database.schema.object reaches a linked server, which is a
		// different database with its own credentials and no analyzer.
		if len(parts) >= 4 {
			return fmt.Sprintf("SQL Server linked-server (four-part) names are not permitted in consumer SQL: %s", table)
		}
		if len(parts) >= 2 && roSQLServerSystemSchemas[first] {
			return fmt.Sprintf("SQL Server system tables are not permitted in consumer SQL: %s", table)
		}
		for _, p := range parts[:len(parts)-1] {
			if p == "sys" {
				return fmt.Sprintf("SQL Server system tables are not permitted in consumer SQL: %s", table)
			}
		}
	case "oracle":
		if len(parts) >= 2 && (first == "sys" || first == "system") {
			return fmt.Sprintf("Oracle system schemas are not permitted in consumer SQL: %s", table)
		}
		if strings.HasPrefix(last, "v$") || strings.HasPrefix(last, "gv$") || strings.HasPrefix(last, "v_$") ||
			strings.HasPrefix(last, "gv_$") || strings.HasPrefix(last, "x$") || strings.HasPrefix(last, "dba_") ||
			strings.HasPrefix(last, "cdb_") || last == "all_users" {
			return fmt.Sprintf("Oracle system/dictionary views are not permitted in consumer SQL: %s", table)
		}
	case "trino":
		if lower == "system" || strings.HasPrefix(lower, "system.") {
			return fmt.Sprintf("Trino system tables are not permitted in consumer SQL: %s", table)
		}
		// catalog.system.* is the connector-scoped system schema.
		if len(parts) >= 3 && parts[1] == "system" {
			return fmt.Sprintf("Trino system tables are not permitted in consumer SQL: %s", table)
		}
	}
	return ""
}

func splitRelationName(name string) (string, string) {
	if i := strings.LastIndexByte(name, '.'); i >= 0 {
		return name[:i], name[i+1:]
	}
	return "", name
}

func lexReadOnlyDialect(sql, dialect string) ([]roToken, error) {
	isSQLServer := dialect == "sqlserver"
	isOracle := dialect == "oracle"
	var tokens []roToken
	var parenStack []int
	var bracketStack []int

	n := len(sql)
	// Every loop iteration appends at most one token, starting at the offset
	// where the iteration began, so offsets are recorded on the next pass.
	located, tokStart := 0, 0
	locate := func(end int) {
		if len(tokens) > located {
			tokens[located].pos, tokens[located].end = tokStart, end
			located = len(tokens)
		}
	}
	for i := 0; i < n; {
		locate(i)
		tokStart = i
		ch := sql[i]
		if isSpace(ch) {
			i++
			continue
		}
		// Line comment: --
		if ch == '-' && i+1 < n && sql[i+1] == '-' {
			if j := strings.IndexAny(sql[i+2:], "\r\n"); j >= 0 {
				i += 2 + j
			} else {
				i = n
			}
			continue
		}
		// Block comment: /* ... */. SQL Server nests block comments, so an inner
		// "/*" moves the engine's comment end past the first "*/" and can turn
		// what looks like a string literal here into executable code. Reject
		// nesting there instead of modelling it (fail closed).
		if ch == '/' && i+1 < n && sql[i+1] == '*' {
			end := strings.Index(sql[i+2:], "*/")
			if end < 0 {
				return nil, fmt.Errorf("unterminated block comment")
			}
			if isSQLServer && strings.Contains(sql[i+2:i+2+end], "/*") {
				return nil, fmt.Errorf("nested block comments are not permitted in %s SQL", dialect)
			}
			i += 2 + end + 2
			continue
		}
		// Reject stray block-comment closer (fail closed against nested comment smuggling).
		if ch == '*' && i+1 < n && sql[i+1] == '/' {
			return nil, fmt.Errorf("unexpected block comment terminator")
		}
		// Oracle alternative quotes: q'[...]', q'{...}', q'(...)', q'<...>', q'!...!'
		if isOracle && isOracleAltQuotePrefix(sql, i) {
			j, err := scanOracleAltQuote(sql, i)
			if err != nil {
				return nil, err
			}
			tokens = append(tokens, roToken{kind: roTokString, raw: sql[i:j], depth: len(parenStack)})
			i = j
			continue
		}
		// Single-quoted string literal ('' escape; backslash is literal in SQL Server/Oracle/Trino).
		if ch == '\'' {
			j, err := scanQuoted(sql, i, '\'', false)
			if err != nil {
				return nil, err
			}
			tokens = append(tokens, roToken{kind: roTokString, raw: sql[i:j], depth: len(parenStack)})
			i = j
			continue
		}
		// Double-quoted identifier ("" escape).
		if ch == '"' {
			j, err := scanQuoted(sql, i, '"', false)
			if err != nil {
				return nil, fmt.Errorf("unterminated quoted identifier")
			}
			inner := strings.ReplaceAll(sql[i+1:j-1], `""`, `"`)
			tokens = append(tokens, roToken{kind: roTokIdent, raw: inner, upper: strings.ToUpper(inner), quoted: true, depth: len(parenStack)})
			i = j
			continue
		}
		// SQL Server [bracketed] identifier (]] escape).
		if isSQLServer && ch == '[' {
			j, err := scanSQLServerBracket(sql, i)
			if err != nil {
				return nil, err
			}
			inner := strings.ReplaceAll(sql[i+1:j-1], "]]", "]")
			tokens = append(tokens, roToken{kind: roTokIdent, raw: inner, upper: strings.ToUpper(inner), quoted: true, depth: len(parenStack)})
			i = j
			continue
		}
		// Reject backticks and stray backslashes outside strings (fail closed).
		if ch == '`' {
			return nil, fmt.Errorf("backtick identifiers are not permitted in %s SQL", dialect)
		}
		if ch == '\\' {
			return nil, fmt.Errorf("unexpected backslash in %s SQL", dialect)
		}
		// Trino lambda operator ->
		if ch == '-' && i+1 < n && sql[i+1] == '>' {
			tokens = append(tokens, roToken{kind: roTokArrow, raw: "->", depth: len(parenStack)})
			i += 2
			continue
		}
		// Parentheses & brackets
		switch ch {
		case '(':
			idx := len(tokens)
			tokens = append(tokens, roToken{kind: roTokLParen, raw: "(", depth: len(parenStack)})
			parenStack = append(parenStack, idx)
			i++
			continue
		case ')':
			if len(parenStack) == 0 {
				return nil, fmt.Errorf("unbalanced parentheses")
			}
			openIdx := parenStack[len(parenStack)-1]
			parenStack = parenStack[:len(parenStack)-1]
			tokens[openIdx].close = len(tokens)
			tokens = append(tokens, roToken{kind: roTokRParen, raw: ")", depth: len(parenStack)})
			i++
			continue
		case '[':
			if isSQLServer {
				return nil, fmt.Errorf("unterminated bracketed identifier")
			}
			idx := len(tokens)
			tokens = append(tokens, roToken{kind: roTokLBracket, raw: "[", depth: len(parenStack)})
			bracketStack = append(bracketStack, idx)
			i++
			continue
		case ']':
			if isSQLServer || len(bracketStack) == 0 {
				return nil, fmt.Errorf("unbalanced brackets")
			}
			openIdx := bracketStack[len(bracketStack)-1]
			bracketStack = bracketStack[:len(bracketStack)-1]
			tokens[openIdx].close = len(tokens)
			tokens = append(tokens, roToken{kind: roTokRBracket, raw: "]", depth: len(parenStack)})
			i++
			continue
		case '.':
			tokens = append(tokens, roToken{kind: roTokDot, raw: ".", depth: len(parenStack)})
			i++
			continue
		case ',':
			tokens = append(tokens, roToken{kind: roTokComma, raw: ",", depth: len(parenStack)})
			i++
			continue
		case ';':
			tokens = append(tokens, roToken{kind: roTokSemi, raw: ";", depth: len(parenStack)})
			i++
			continue
		case '*':
			tokens = append(tokens, roToken{kind: roTokStar, raw: "*", depth: len(parenStack)})
			i++
			continue
		case '?':
			tokens = append(tokens, roToken{kind: roTokQuestion, raw: "?", depth: len(parenStack)})
			i++
			continue
		case ':':
			if i+1 < n && isIdentStart(sql[i+1]) {
				j := i + 2
				for j < n && isIdentChar(sql[j]) {
					j++
				}
				tokens = append(tokens, roToken{kind: roTokColon, raw: sql[i:j], depth: len(parenStack)})
				i = j
				continue
			}
			tokens = append(tokens, roToken{kind: roTokOp, raw: ":", depth: len(parenStack)})
			i++
			continue
		}
		// Numbers
		if ch >= '0' && ch <= '9' {
			j := i + 1
			for j < n && ((sql[j] >= '0' && sql[j] <= '9') || sql[j] == '.' || sql[j] == '_' ||
				sql[j] == 'e' || sql[j] == 'E' ||
				((sql[j] == '+' || sql[j] == '-') && (sql[j-1] == 'e' || sql[j-1] == 'E'))) {
				j++
			}
			tokens = append(tokens, roToken{kind: roTokNumber, raw: sql[i:j], depth: len(parenStack)})
			i = j
			continue
		}
		// Identifiers & keywords (also SQL Server @vars / #temp and Oracle $/# in identifiers).
		if isIdentStart(ch) || (isSQLServer && (ch == '@' || ch == '#')) {
			j := i + 1
			for j < n && isROIdentChar(sql[j], isOracle, isSQLServer) {
				j++
			}
			raw := sql[i:j]
			tokens = append(tokens, roToken{kind: roTokIdent, raw: raw, upper: strings.ToUpper(raw), depth: len(parenStack)})
			i = j
			continue
		}
		// Operators & punctuation
		if isROOperatorByte(ch) {
			tokens = append(tokens, roToken{kind: roTokOp, raw: sql[i : i+1], depth: len(parenStack)})
			i++
			continue
		}
		return nil, fmt.Errorf("unexpected character %q in %s SQL", ch, dialect)
	}
	locate(n)

	if len(parenStack) != 0 {
		return nil, fmt.Errorf("unbalanced parentheses")
	}
	if len(bracketStack) != 0 {
		return nil, fmt.Errorf("unbalanced brackets")
	}
	return tokens, nil
}

func isROIdentChar(b byte, isOracle, isSQLServer bool) bool {
	if isIdentChar(b) {
		return true
	}
	if isOracle && (b == '$' || b == '#') {
		return true
	}
	if isSQLServer && (b == '@' || b == '#' || b == '$') {
		return true
	}
	return false
}

func isROOperatorByte(b byte) bool {
	switch b {
	case '=', '<', '>', '!', '+', '-', '/', '%', '|', '&', '^', '~', '@':
		return true
	}
	return false
}
