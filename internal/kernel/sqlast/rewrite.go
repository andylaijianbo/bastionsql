package sqlast

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// ParamBinding records an ordered positional driver binding mapped from a :name parameter.
type ParamBinding struct {
	Name  string `json:"name"`
	Index int    `json:"index"`
}

// HasReturningClause reports whether sql contains a RETURNING keyword in code
// segments (skipping comments, string literals, quoted identifiers, and
// dollar-quoted strings). It is used to choose between QueryContext and
// ExecContext without being fooled by the word "returning" inside strings or
// comments.
func HasReturningClause(sql, dialect string) bool {
	norm := NormalizeDialect(dialect)
	isPG, isMySQL, isSQLite := norm == "postgresql", norm == "mysql", norm == "sqlite"
	isSQLServer, isOracle := norm == "sqlserver", norm == "oracle"
	for i, n := 0, len(sql); i < n; {
		if next, skipped, err := skipNonCode(sql, i, isPG, isMySQL, isSQLite, isSQLServer, isOracle); err != nil {
			return false
		} else if skipped {
			i = next
			continue
		}
		ch := sql[i]
		if (ch == 'r' || ch == 'R') && i+9 <= n && strings.EqualFold(sql[i:i+9], "RETURNING") {
			beforeOK := i == 0 || !isIdentPart(sql[i-1])
			afterOK := i+9 == n || !isIdentPart(sql[i+9])
			if beforeOK && afterOK {
				return true
			}
		}
		i++
	}
	return false
}

func isIdentPart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$'
}

// RewritePlaceholders converts :param placeholders in SQL code segments into dialect-native
// positional placeholders ($1..$n for postgresql; ? for mysql and sqlite).
func RewritePlaceholders(sql, dialect string) (string, []ParamBinding, error) {
	driverSQL, _, bindings, err := scanAndRewrite(sql, dialect, false)
	return driverSQL, bindings, err
}

// skipNonCode advances past comments, string literals, quoted identifiers,
// SQL Server brackets, Oracle alternative quotes, and PG dollar-quotes.
// Returns (nextIdx, true, err) if sql[i] began a non-code segment.
func skipNonCode(sql string, i int, isPG, isMySQL, isSQLite, isSQLServer, isOracle bool) (int, bool, error) {
	n, ch := len(sql), sql[i]
	if ch == '-' && i+1 < n && sql[i+1] == '-' && (!isMySQL || i+2 == n || isSpace(sql[i+2])) {
		// SQL dialects terminate -- comments at LF or CR (a lone CR must not
		// leave the lexer inside a comment that the engine already closed).
		if j := strings.IndexAny(sql[i+2:], "\r\n"); j >= 0 {
			return i + 2 + j, true, nil
		}
		return n, true, nil
	}
	if isMySQL && ch == '#' {
		if j := strings.IndexAny(sql[i+1:], "\r\n"); j >= 0 {
			return i + 1 + j, true, nil
		}
		return n, true, nil
	}
	if ch == '/' && i+1 < n && sql[i+1] == '*' {
		if isMySQL && i+2 < n && (sql[i+2] == '!' || (i+3 < n && (sql[i+2] == 'M' || sql[i+2] == 'm') && sql[i+3] == '!')) {
			return 0, false, errors.New("MySQL conditional executable comments are not permitted")
		}
		// PostgreSQL and SQL Server nest block comments.
		j, err := skipBlockComment(sql, i, isPG || isSQLServer)
		if err != nil {
			return 0, false, err
		}
		return j, true, nil
	}
	if isOracle && isOracleAltQuotePrefix(sql, i) {
		j, err := scanOracleAltQuote(sql, i)
		return j, true, err
	}
	if ch == '\'' {
		j, err := scanQuoted(sql, i, '\'', isMySQL || (isPG && isPgEscapePrefix(sql, i)))
		return j, true, err
	}
	if ch == '"' {
		j, err := scanQuoted(sql, i, '"', isMySQL)
		if err != nil {
			return 0, false, errors.New("unterminated quoted identifier")
		}
		return j, true, nil
	}
	if ch == '`' && !isPG {
		j, err := scanQuoted(sql, i, '`', false)
		if err != nil {
			return 0, false, errors.New("unterminated backtick identifier")
		}
		return j, true, nil
	}
	if isSQLite && ch == '[' {
		end := strings.IndexByte(sql[i+1:], ']')
		if end < 0 {
			return 0, false, errors.New("unterminated bracketed identifier")
		}
		return i + 1 + end + 1, true, nil
	}
	if isSQLServer && ch == '[' {
		j, err := scanSQLServerBracket(sql, i)
		return j, true, err
	}
	if isPG && ch == '$' && (i == 0 || !isIdentBefore(sql[:i])) {
		if tag, ok := matchDollarTag(sql[i:]); ok {
			start := i + len(tag)
			endIdx := strings.Index(sql[start:], tag)
			if endIdx < 0 {
				return 0, false, fmt.Errorf("unterminated dollar-quoted string %s", tag)
			}
			return start + endIdx + len(tag), true, nil
		}
	}
	return 0, false, nil
}

func validateSQLInput(sql string) error {
	if strings.TrimSpace(sql) == "" {
		return errors.New("SQL statement is empty")
	}
	if strings.IndexByte(sql, 0) >= 0 {
		return errors.New("NUL byte not permitted in SQL")
	}
	return nil
}

func scanAndRewrite(sql, dialect string, alsoPG bool) (driverSQL, pgSQL string, bindings []ParamBinding, err error) {
	if err := validateSQLInput(sql); err != nil {
		return "", "", nil, err
	}
	norm := NormalizeDialect(dialect)
	isPG, isMySQL, isSQLite := norm == "postgresql", norm == "mysql", norm == "sqlite"
	isSQLServer, isOracle := norm == "sqlserver", norm == "oracle"
	var out, pgOut strings.Builder
	chunkStart, pgChunkStart := 0, 0
	var inlineNames [8]string
	var inlineCount, pgCount int
	var overflowIdx map[string]int

	for i, n := 0, len(sql); i < n; {
		ch := sql[i]
		// Fast skip for normal ASCII code bytes that cannot start comments/quotes/colons.
		if ch != ':' && ch != '\'' && ch != '"' && ch != '-' && ch != '/' && ch != '`' && ch != '#' && ch != '[' && ch != '$' && !(isOracle && (ch == 'q' || ch == 'Q')) {
			i++
			continue
		}
		if next, skipped, sErr := skipNonCode(sql, i, isPG, isMySQL, isSQLite, isSQLServer, isOracle); sErr != nil {
			return "", "", nil, sErr
		} else if skipped {
			i = next
			continue
		}
		// Native positional markers ($1 on PG, :1 on Oracle) are rejected:
		// they collide with rewritten :name parameters and with wrapper LIMIT binds.
		if isPG && ch == '$' && i+1 < n && sql[i+1] >= '0' && sql[i+1] <= '9' && !isIdentBefore(sql[:i]) {
			return "", "", nil, errors.New("Native positional parameters ($N) are not permitted; use named :param placeholders")
		}
		if ch != ':' {
			i++
			continue
		}
		if i+1 < n && (sql[i+1] == ':' || sql[i+1] == '=') {
			i += 2
			continue
		}
		if i > 0 && (isIdentChar(sql[i-1]) || sql[i-1] == ':') {
			i++
			continue
		}
		if isOracle && i+1 < n && sql[i+1] >= '0' && sql[i+1] <= '9' {
			return "", "", nil, errors.New("Native positional parameters (:N) are not permitted; use named :param placeholders")
		}
		if i+1 >= n || !isIdentStart(sql[i+1]) {
			i++
			continue
		}
		j := i + 2
		for j < n && isIdentChar(sql[j]) {
			j++
		}
		paramName := sql[i+1 : j]
		if out.Len() == 0 {
			out.Grow(n + 16)
		}
		if i > chunkStart {
			out.WriteString(sql[chunkStart:i])
		}
		if alsoPG {
			if pgOut.Len() == 0 {
				pgOut.Grow(n + 16)
			}
			if i > pgChunkStart {
				pgOut.WriteString(sql[pgChunkStart:i])
			}
		}

		var numBuf [20]byte
		if isPG || alsoPG {
			idx, isNew := 0, false
			for k := 0; k < inlineCount; k++ {
				if inlineNames[k] == paramName {
					idx = k + 1
					break
				}
			}
			if idx == 0 && overflowIdx != nil {
				idx = overflowIdx[paramName]
			}
			if idx == 0 {
				pgCount++
				idx, isNew = pgCount, true
				if inlineCount < len(inlineNames) {
					inlineNames[inlineCount] = paramName
					inlineCount++
				} else {
					if overflowIdx == nil {
						overflowIdx = make(map[string]int, 8)
					}
					overflowIdx[paramName] = idx
				}
			}
			if isPG {
				if isNew {
					bindings = append(bindings, ParamBinding{Name: paramName, Index: idx})
				}
				out.WriteByte('$')
				out.Write(strconv.AppendInt(numBuf[:0], int64(idx), 10))
			} else {
				pgOut.WriteByte('$')
				pgOut.Write(strconv.AppendInt(numBuf[:0], int64(idx), 10))
				bindings = append(bindings, ParamBinding{Name: paramName, Index: len(bindings) + 1})
				if isOracle {
					out.WriteByte(':')
					out.Write(strconv.AppendInt(numBuf[:0], int64(len(bindings)), 10))
				} else {
					out.WriteByte('?')
				}
			}
		} else {
			bindings = append(bindings, ParamBinding{Name: paramName, Index: len(bindings) + 1})
			if isOracle {
				out.WriteByte(':')
				out.Write(strconv.AppendInt(numBuf[:0], int64(len(bindings)), 10))
			} else {
				out.WriteByte('?')
			}
		}
		chunkStart, pgChunkStart = j, j
		i = j
	}
	if chunkStart == 0 {
		return sql, sql, nil, nil
	}
	out.WriteString(sql[chunkStart:])
	driverSQL = out.String()
	if alsoPG {
		pgOut.WriteString(sql[pgChunkStart:])
		pgSQL = pgOut.String()
	} else if isPG {
		pgSQL = driverSQL
	}
	return driverSQL, pgSQL, bindings, nil
}

// StripTrailingSemicolon removes at most one trailing semicolon in a trailing code segment.
func StripTrailingSemicolon(sql, dialect string) (string, error) {
	if err := validateSQLInput(sql); err != nil {
		return "", err
	}
	if strings.IndexByte(sql, ';') < 0 {
		return strings.TrimSpace(sql), nil
	}
	norm := NormalizeDialect(dialect)
	isPG, isMySQL, isSQLite := norm == "postgresql", norm == "mysql", norm == "sqlite"
	isSQLServer, isOracle := norm == "sqlserver", norm == "oracle"
	lastSemi, seenAfter := -1, false
	for i, n := 0, len(sql); i < n; {
		ch := sql[i]
		if next, skipped, err := skipNonCode(sql, i, isPG, isMySQL, isSQLite, isSQLServer, isOracle); err != nil {
			return "", err
		} else if skipped {
			i = next
			continue
		}
		if !isSpace(ch) {
			if ch == ';' {
				lastSemi, seenAfter = i, false
			} else if lastSemi >= 0 {
				seenAfter = true
			}
		}
		i++
	}
	if lastSemi >= 0 && !seenAfter {
		return strings.TrimSpace(sql[:lastSemi] + sql[lastSemi+1:]), nil
	}
	return strings.TrimSpace(sql), nil
}

func scanQuoted(sql string, start int, quote byte, allowBackslash bool) (int, error) {
	for j, n := start+1, len(sql); j < n; {
		if allowBackslash && sql[j] == '\\' {
			if j+1 >= n {
				return 0, errors.New("unterminated escaped string literal")
			}
			j += 2
			continue
		}
		if sql[j] == quote {
			if j+1 < n && sql[j+1] == quote {
				j += 2
				continue
			}
			return j + 1, nil
		}
		j++
	}
	return 0, errors.New("unterminated string literal")
}

func isSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\r' || b == '\n' || b == '\f' || b == '\v'
}

func isPgEscapePrefix(sql string, quoteIdx int) bool {
	if quoteIdx <= 0 || (sql[quoteIdx-1] != 'E' && sql[quoteIdx-1] != 'e') {
		return false
	}
	return quoteIdx == 1 || !isIdentBefore(sql[:quoteIdx-1])
}

func isIdentBefore(prefix string) bool {
	r, _ := utf8.DecodeLastRuneInString(prefix)
	return r != utf8.RuneError && (unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '$')
}

func matchDollarTag(s string) (string, bool) {
	if len(s) < 2 || s[0] != '$' {
		return "", false
	}
	if s[1] == '$' {
		return "$$", true
	}
	r, size := utf8.DecodeRuneInString(s[1:])
	if r == utf8.RuneError || (!unicode.IsLetter(r) && r != '_') {
		return "", false
	}
	for i := 1 + size; i < len(s); {
		if s[i] == '$' {
			return s[:i+1], true
		}
		r, w := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError || (!unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_') {
			return "", false
		}
		i += w
	}
	return "", false
}

func scanSQLServerBracket(sql string, start int) (int, error) {
	for j, n := start+1, len(sql); j < n; j++ {
		if sql[j] == ']' {
			if j+1 < n && sql[j+1] == ']' {
				j++
				continue
			}
			return j + 1, nil
		}
	}
	return 0, errors.New("unterminated bracketed identifier")
}

func isOracleAltQuotePrefix(sql string, i int) bool {
	if i+2 >= len(sql) {
		return false
	}
	ch := sql[i]
	if (ch != 'q' && ch != 'Q') || sql[i+1] != '\'' {
		return false
	}
	if i == 0 || !isIdentBefore(sql[:i]) {
		return true
	}
	prev := sql[i-1]
	return (prev == 'n' || prev == 'N') && (i == 1 || !isIdentBefore(sql[:i-1]))
}

func oracleAltQuoteCloser(open byte) (byte, bool) {
	switch open {
	case '[':
		return ']', true
	case '{':
		return '}', true
	case '(':
		return ')', true
	case '<':
		return '>', true
	case '!':
		return '!', true
	default:
		if open > ' ' && open < 0x7f {
			return open, true
		}
		return 0, false
	}
}

func scanOracleAltQuote(sql string, i int) (int, error) {
	closer, ok := oracleAltQuoteCloser(sql[i+2])
	if !ok {
		return 0, errors.New("invalid Oracle alternative quote delimiter")
	}
	for j, n := i+3, len(sql); j < n; j++ {
		if sql[j] == closer && j+1 < n && sql[j+1] == '\'' {
			return j + 2, nil
		}
	}
	return 0, errors.New("unterminated Oracle alternative quote literal")
}

func isIdentStart(b byte) bool { return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_' }
func isIdentChar(b byte) bool  { return isIdentStart(b) || (b >= '0' && b <= '9') }

// skipBlockComment returns the index just past the block comment starting at
// sql[start]. With nested set, each inner "/*" needs its own "*/".
func skipBlockComment(sql string, start int, nested bool) (int, error) {
	depth, j, n := 1, start+2, len(sql)
	for j < n && depth > 0 {
		if nested && sql[j] == '/' && j+1 < n && sql[j+1] == '*' {
			depth++
			j += 2
		} else if sql[j] == '*' && j+1 < n && sql[j+1] == '/' {
			depth--
			j += 2
		} else {
			j++
		}
	}
	if depth > 0 {
		return 0, errors.New("unterminated block comment")
	}
	return j, nil
}
