package sqlast

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
)

// SegmentType classifies lexed spans of SQL input.
type SegmentType string

const (
	SegmentCode       SegmentType = "code"
	SegmentComment    SegmentType = "comment"
	SegmentString     SegmentType = "string"
	SegmentIdentifier SegmentType = "identifier"
)

// Segment is one contiguous lexed slice of SQL.
type Segment struct {
	Type  SegmentType
	Value string
}

// NormalizeDialect canonicalizes SQL dialect names.
func NormalizeDialect(dialect string) string {
	switch strings.ToLower(strings.TrimSpace(dialect)) {
	case "", "postgresql", "postgres", "pg":
		return "postgresql"
	case "mysql":
		return "mysql"
	case "sqlite", "sqlite3":
		return "sqlite"
	default:
		return strings.ToLower(strings.TrimSpace(dialect))
	}
}

// ScanSQL lexes SQL into typed segments while failing closed on unterminated
// strings, identifiers, dollar-quotes, or nested block comments.
func ScanSQL(sql string, dialect string) ([]Segment, error) {
	if strings.TrimSpace(sql) == "" {
		return nil, errors.New("SQL statement is empty")
	}

	norm := NormalizeDialect(dialect)
	backslashStrings := norm == "mysql"
	var segments []Segment
	var codeBuf strings.Builder

	flushCode := func() {
		if codeBuf.Len() > 0 {
			segments = append(segments, Segment{Type: SegmentCode, Value: codeBuf.String()})
			codeBuf.Reset()
		}
	}

	n := len(sql)
	for i := 0; i < n; {
		ch := sql[i]

		// 1. Line comment: -- ...
		if ch == '-' && i+1 < n && sql[i+1] == '-' {
			flushCode()
			j := i + 2
			for j < n && sql[j] != '\n' {
				j++
			}
			if j < n && sql[j] == '\n' {
				j++
			}
			segments = append(segments, Segment{Type: SegmentComment, Value: sql[i:j]})
			i = j
			continue
		}

		// 2. MySQL # line comment
		if norm == "mysql" && ch == '#' {
			flushCode()
			j := i + 1
			for j < n && sql[j] != '\n' {
				j++
			}
			if j < n && sql[j] == '\n' {
				j++
			}
			segments = append(segments, Segment{Type: SegmentComment, Value: sql[i:j]})
			i = j
			continue
		}

		// 3. Block comment: /* ... */ (supports PostgreSQL nested block comments)
		if ch == '/' && i+1 < n && sql[i+1] == '*' {
			flushCode()
			depth := 1
			j := i + 2
			for j < n && depth > 0 {
				if norm == "postgresql" && sql[j] == '/' && j+1 < n && sql[j+1] == '*' {
					depth++
					j += 2
					continue
				}
				if sql[j] == '*' && j+1 < n && sql[j+1] == '/' {
					depth--
					j += 2
					continue
				}
				j++
			}
			if depth > 0 {
				return nil, errors.New("unterminated block comment")
			}
			segments = append(segments, Segment{Type: SegmentComment, Value: sql[i:j]})
			i = j
			continue
		}

		// 4. Single-quoted string literal: '...'
		if ch == '\'' {
			flushCode()
			isEscapeStr := backslashStrings || (norm == "postgresql" && isPgEscapePrefix(sql, i))
			j := i + 1
			closed := false
			for j < n {
				if isEscapeStr && sql[j] == '\\' {
					if j+1 >= n {
						return nil, errors.New("unterminated escaped string literal")
					}
					j += 2
					continue
				}
				if sql[j] == '\'' {
					if j+1 < n && sql[j+1] == '\'' {
						j += 2
						continue
					}
					j++
					closed = true
					break
				}
				j++
			}
			if !closed {
				return nil, errors.New("unterminated string literal")
			}
			segments = append(segments, Segment{Type: SegmentString, Value: sql[i:j]})
			i = j
			continue
		}

		// 5. Double-quoted identifier: "..."
		if ch == '"' {
			flushCode()
			j := i + 1
			closed := false
			for j < n {
				if sql[j] == '"' {
					if j+1 < n && sql[j+1] == '"' {
						j += 2
						continue
					}
					j++
					closed = true
					break
				}
				j++
			}
			if !closed {
				return nil, errors.New("unterminated quoted identifier")
			}
			segments = append(segments, Segment{Type: SegmentIdentifier, Value: sql[i:j]})
			i = j
			continue
		}

		// 6. Backtick identifier: `...`
		if ch == '`' {
			flushCode()
			j := i + 1
			closed := false
			for j < n {
				if sql[j] == '`' {
					if j+1 < n && sql[j+1] == '`' {
						j += 2
						continue
					}
					j++
					closed = true
					break
				}
				j++
			}
			if !closed {
				return nil, errors.New("unterminated backtick identifier")
			}
			segments = append(segments, Segment{Type: SegmentIdentifier, Value: sql[i:j]})
			i = j
			continue
		}

		// 7. PostgreSQL dollar-quoted string: $$...$$ or $tag$...$tag$
		if norm == "postgresql" && ch == '$' {
			if tag, ok := matchDollarTag(sql[i:]); ok {
				flushCode()
				startContent := i + len(tag)
				endIdx := strings.Index(sql[startContent:], tag)
				if endIdx < 0 {
					return nil, fmt.Errorf("unterminated dollar-quoted string %s", tag)
				}
				endPos := startContent + endIdx + len(tag)
				segments = append(segments, Segment{Type: SegmentString, Value: sql[i:endPos]})
				i = endPos
				continue
			}
		}

		codeBuf.WriteByte(ch)
		i++
	}

	flushCode()
	return segments, nil
}

func isPgEscapePrefix(sql string, quoteIdx int) bool {
	if quoteIdx <= 0 {
		return false
	}
	prev := sql[quoteIdx-1]
	if prev != 'E' && prev != 'e' {
		return false
	}
	if quoteIdx == 1 {
		return true
	}
	before := rune(sql[quoteIdx-2])
	return !unicode.IsLetter(before) && !unicode.IsDigit(before) && before != '_'
}

func matchDollarTag(s string) (string, bool) {
	if len(s) < 2 || s[0] != '$' {
		return "", false
	}
	if s[1] == '$' {
		return "$$", true
	}
	if !isIdentStart(s[1]) {
		return "", false
	}
	for i := 2; i < len(s); i++ {
		if s[i] == '$' {
			return s[:i+1], true
		}
		if !isIdentChar(s[i]) {
			return "", false
		}
	}
	return "", false
}

func isIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isIdentChar(b byte) bool {
	return isIdentStart(b) || (b >= '0' && b <= '9')
}
