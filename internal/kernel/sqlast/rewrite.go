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

// NormalizeDialect canonicalizes SQL dialect names to the parser family used
// for validation. MySQL-wire warehouses (StarRocks, Doris, TiDB, MariaDB) share
// the MySQL parser; ClickHouse and Trino keep their own grammar families.
func NormalizeDialect(dialect string) string {
	switch strings.ToLower(strings.TrimSpace(dialect)) {
	case "", "postgresql", "postgres", "pg":
		return "postgresql"
	case "mysql", "mariadb", "starrocks", "doris", "tidb":
		return "mysql"
	case "sqlite", "sqlite3":
		return "sqlite"
	case "clickhouse", "ch":
		return "clickhouse"
	case "trino", "presto":
		return "trino"
	case "sqlserver", "mssql":
		return "sqlserver"
	case "oracle", "ora":
		return "oracle"
	default:
		return strings.ToLower(strings.TrimSpace(dialect))
	}
}

// RewritePlaceholders converts :param placeholders in SQL code segments into dialect-native
// positional placeholders ($1..$n for postgresql; ? for mysql and sqlite).
func RewritePlaceholders(sql, dialect string) (string, []ParamBinding, error) {
	driverSQL, _, bindings, err := scanAndRewrite(sql, dialect, false)
	return driverSQL, bindings, err
}

// skipNonCode advances past comments, string literals, quoted identifiers, and PG dollar-quotes.
// Returns (nextIdx, true, err) if sql[i] began a non-code segment.
func skipNonCode(sql string, i int, isPG, isMySQL, isSQLite bool) (int, bool, error) {
	n, ch := len(sql), sql[i]
	if ch == '-' && i+1 < n && sql[i+1] == '-' && (!isMySQL || i+2 == n || isSpace(sql[i+2])) {
		if j := strings.IndexByte(sql[i+2:], '\n'); j >= 0 {
			return i + 2 + j + 1, true, nil
		}
		return n, true, nil
	}
	if isMySQL && ch == '#' {
		if j := strings.IndexByte(sql[i+1:], '\n'); j >= 0 {
			return i + 1 + j + 1, true, nil
		}
		return n, true, nil
	}
	if ch == '/' && i+1 < n && sql[i+1] == '*' {
		if isMySQL && i+2 < n && (sql[i+2] == '!' || (i+3 < n && (sql[i+2] == 'M' || sql[i+2] == 'm') && sql[i+3] == '!')) {
			return 0, false, errors.New("MySQL conditional executable comments are not permitted")
		}
		depth, j := 1, i+2
		for j < n && depth > 0 {
			if isPG && sql[j] == '/' && j+1 < n && sql[j+1] == '*' {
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
			return 0, false, errors.New("unterminated block comment")
		}
		return j, true, nil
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
	isOracle := norm == "oracle"
	var out, pgOut strings.Builder
	chunkStart, pgChunkStart := 0, 0
	var inlineNames [8]string
	var inlineCount, pgCount int
	var overflowIdx map[string]int

	for i, n := 0, len(sql); i < n; {
		ch := sql[i]
		// Fast skip for normal ASCII code bytes that cannot start comments/quotes/colons.
		if ch != ':' && ch != '\'' && ch != '"' && ch != '-' && ch != '/' && ch != '`' && ch != '#' && ch != '[' && ch != '$' {
			i++
			continue
		}
		if next, skipped, sErr := skipNonCode(sql, i, isPG, isMySQL, isSQLite); sErr != nil {
			return "", "", nil, sErr
		} else if skipped {
			i = next
			continue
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
	lastSemi, seenAfter := -1, false
	for i, n := 0, len(sql); i < n; {
		ch := sql[i]
		if next, skipped, err := skipNonCode(sql, i, isPG, isMySQL, isSQLite); err != nil {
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

func isIdentStart(b byte) bool { return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_' }
func isIdentChar(b byte) bool  { return isIdentStart(b) || (b >= '0' && b <= '9') }
