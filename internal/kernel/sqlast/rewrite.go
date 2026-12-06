package sqlast

import (
	"fmt"
	"strings"
)

// ParamBinding records an ordered positional driver binding mapped from a :name parameter.
type ParamBinding struct {
	Name  string `json:"name"`
	Index int    `json:"index"`
}

// RewritePlaceholders converts :param placeholders in SQL code segments into dialect-native
// positional placeholders ($1..$n for postgresql; ? for mysql and sqlite).
// PostgreSQL ::type casts, strings, comments, identifiers, and $$...$$ blocks are preserved untouched.
func RewritePlaceholders(sql string, dialect string) (string, []ParamBinding, error) {
	segments, err := ScanSQL(sql, dialect)
	if err != nil {
		return "", nil, err
	}

	norm := NormalizeDialect(dialect)
	var out strings.Builder
	var bindings []ParamBinding
	pgIndex := make(map[string]int)

	for _, seg := range segments {
		if seg.Type != SegmentCode {
			out.WriteString(seg.Value)
			continue
		}

		code := seg.Value
		for i := 0; i < len(code); {
			if code[i] == ':' {
				// Preserve PostgreSQL ::type casts and := assignment operators
				if i+1 < len(code) && (code[i+1] == ':' || code[i+1] == '=') {
					out.WriteByte(code[i])
					out.WriteByte(code[i+1])
					i += 2
					continue
				}
				// Ignore double-colon suffix if immediately preceded by ':' (e.g. a:::b)
				if i > 0 && code[i-1] == ':' {
					out.WriteByte(':')
					i++
					continue
				}

				if i+1 < len(code) && isIdentStart(code[i+1]) {
					j := i + 2
					for j < len(code) && isIdentChar(code[j]) {
						j++
					}
					paramName := code[i+1 : j]
					if norm == "postgresql" {
						idx, exists := pgIndex[paramName]
						if !exists {
							idx = len(bindings) + 1
							pgIndex[paramName] = idx
							bindings = append(bindings, ParamBinding{Name: paramName, Index: idx})
						}
						out.WriteString(fmt.Sprintf("$%d", idx))
					} else {
						idx := len(bindings) + 1
						bindings = append(bindings, ParamBinding{Name: paramName, Index: idx})
						out.WriteByte('?')
					}
					i = j
					continue
				}
			}

			out.WriteByte(code[i])
			i++
		}
	}

	return out.String(), bindings, nil
}

// StripTrailingSemicolon removes at most one trailing semicolon in a trailing code segment.
func StripTrailingSemicolon(sql string, dialect string) (string, error) {
	segments, err := ScanSQL(sql, dialect)
	if err != nil {
		return "", err
	}
	idx := len(segments) - 1
	for idx >= 0 && (segments[idx].Type == SegmentComment || (segments[idx].Type == SegmentCode && strings.TrimSpace(segments[idx].Value) == "")) {
		idx--
	}
	if idx >= 0 && segments[idx].Type == SegmentCode {
		trimmed := strings.TrimRight(segments[idx].Value, " \t\r\n")
		if strings.HasSuffix(trimmed, ";") {
			segments[idx].Value = strings.TrimRight(trimmed[:len(trimmed)-1], " \t\r\n")
		}
	}
	var out strings.Builder
	for _, s := range segments {
		out.WriteString(s.Value)
	}
	return strings.TrimSpace(out.String()), nil
}
