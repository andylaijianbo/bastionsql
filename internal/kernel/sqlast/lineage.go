package sqlast

import (
	pg "github.com/pganalyze/pg_query_go/v6"
	"github.com/pingcap/tidb/pkg/parser/ast"
	"google.golang.org/protobuf/reflect/protoreflect"
	"strings"
)

type relationName struct{ schema, table, alias string }
type columnReference struct{ qualifier, name string }
type sourceReferences struct {
	relations []relationName
	columns   []columnReference
	complex   bool
}

func (r *sourceReferences) visitPG(m protoreflect.Message) {
	switch n := m.Interface().(type) {
	case *pg.RangeVar:
		r.relations = append(r.relations, relationName{n.Schemaname, n.Relname, n.GetAlias().GetAliasname()})
	case *pg.ColumnRef:
		var qualifier, name string
		for _, part := range n.Fields {
			qualifier = name
			if part.GetAStar() != nil {
				name = "*"
			} else {
				name = part.GetString_().GetSval()
			}
		}
		r.columns = append(r.columns, columnReference{qualifier, name})
	case *pg.UpdateStmt:
		for _, t := range n.TargetList {
			r.columns = append(r.columns, columnReference{n.GetRelation().GetRelname(), t.GetResTarget().GetName()})
		}
	case *pg.InsertStmt:
		if len(n.Cols) == 0 {
			r.columns = append(r.columns, columnReference{n.GetRelation().GetRelname(), "*"})
		}
		for _, t := range n.Cols {
			r.columns = append(r.columns, columnReference{n.GetRelation().GetRelname(), t.GetResTarget().GetName()})
		}
	case *pg.JoinExpr:
		r.complex = r.complex || n.IsNatural
		for _, col := range n.UsingClause {
			r.columns = append(r.columns, columnReference{"", col.GetString_().GetSval()})
		}
	case *pg.CommonTableExpr, *pg.RangeSubselect:
		r.complex = true
	}
}
func (r *sourceReferences) visitMySQL(node ast.Node) {
	switch n := node.(type) {
	case *ast.TableSource:
		if t, ok := n.Source.(*ast.TableName); ok {
			r.relations = append(r.relations, relationName{t.Schema.O, t.Name.O, n.AsName.O})
		} else {
			r.complex = true
		}
	case *ast.ColumnName:
		r.columns = append(r.columns, columnReference{n.Table.O, n.Name.O})
	case *ast.WildCardField:
		r.columns = append(r.columns, columnReference{n.Table.O, "*"})
	case *ast.Join:
		r.complex = r.complex || n.NaturalJoin
	case *ast.CommonTableExpression:
		r.complex = true
	case *ast.InsertStmt:
		if len(n.Columns) == 0 {
			r.columns = append(r.columns, columnReference{"", "*"})
		}
	}
}

// ColumnDependency distinguishes an explicit column from a wildcard, ambiguous
// join, or unresolved scope. Literals and parameter names are never column refs.
func (a Analysis) ColumnDependency(schema, table, column string) string {
	if !a.IsValid {
		return "unresolved"
	}
	same := strings.EqualFold
	matching := []relationName{}
	for _, r := range a.sources.relations {
		if same(r.table, table) && (r.schema == "" || schema == "" || same(r.schema, schema)) {
			matching = append(matching, r)
		}
	}
	if len(matching) == 0 {
		return ""
	}
	if column == "" {
		return "table"
	}
	status := ""
	for _, ref := range a.sources.columns {
		if !same(ref.name, column) && ref.name != "*" {
			// Selecting the complete relation row also consumes its columns.
			if ref.qualifier == "" {
				for _, r := range matching {
					if same(ref.name, r.alias) || same(ref.name, r.table) {
						status = "possible"
					}
				}
			}
			continue
		}
		for _, r := range matching {
			if ref.qualifier != "" && !same(ref.qualifier, r.table) && !same(ref.qualifier, r.alias) {
				continue
			}
			if ref.name != "*" && !a.sources.complex && (ref.qualifier != "" || len(a.sources.relations) == 1) {
				return "column"
			}
			if ref.name == "*" && !a.sources.complex {
				status = "wildcard"
			} else {
				status = "possible"
			}
		}
	}
	if status == "" && a.sources.complex {
		return "possible"
	}
	return status
}
