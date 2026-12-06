package sqlast

import (
	"fmt"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	lru "github.com/hashicorp/golang-lru/v2"
	pg_query_go "github.com/pganalyze/pg_query_go/v6"
	"github.com/pingcap/tidb/pkg/parser"
	"github.com/pingcap/tidb/pkg/parser/ast"
	_ "github.com/pingcap/tidb/pkg/parser/test_driver"
	pg_query "github.com/wasilibs/go-pgquery"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// Analysis captures normalized AST security and structural metadata for a SQL string.
type Analysis struct {
	IsValid             bool           `json:"isValid"`
	IsMultiple          bool           `json:"isMultiple"`
	IsReadOnly          bool           `json:"isReadOnly"`
	StatementType       string         `json:"statementType"`
	Tables              []string       `json:"tables"`
	HasWhere            bool           `json:"hasWhere"`
	HasLockingClause    bool           `json:"hasLockingClause"`
	HasSelectInto       bool           `json:"hasSelectInto"`
	HasDataModifyingCTE bool           `json:"hasDataModifyingCTE"`
	SideEffectFunctions []string       `json:"sideEffectFunctions,omitempty"`
	DriverSQL           string         `json:"driverSql,omitempty"`
	Bindings            []ParamBinding `json:"bindings,omitempty"`
	Error               string         `json:"error,omitempty"`
}

var blockedSideEffectFunctions = map[string]bool{
	"pg_sleep":              true,
	"pg_terminate_backend":  true,
	"pg_cancel_backend":     true,
	"pg_read_file":          true,
	"pg_read_binary_file":   true,
	"pg_ls_dir":             true,
	"pg_stat_file":          true,
	"pg_advisory_lock":      true,
	"pg_advisory_xact_lock": true,
	"pg_try_advisory_lock":  true,
	"set_config":            true,
	"nextval":               true,
	"setval":                true,
	"dblink":                true,
	"dblink_exec":           true,
	"lo_import":             true,
	"lo_export":             true,
	"lo_unlink":             true,
	"benchmark":             true,
	"load_file":             true,
	"get_lock":              true,
	"release_lock":          true,
	"is_free_lock":          true,
	"is_used_lock":          true,
}

func isSideEffectFuncName(name string) bool {
	fn := strings.ToLower(strings.TrimSpace(name))
	if idx := strings.LastIndexByte(fn, '.'); idx >= 0 {
		fn = fn[idx+1:]
	}
	if blockedSideEffectFunctions[fn] {
		return true
	}
	return strings.HasPrefix(fn, "lo_") || strings.HasPrefix(fn, "dblink_")
}

// Analyzer performs pure-Go dual-dialect SQL AST security analysis with bounded WASM concurrency.
type Analyzer struct {
	cache    *lru.Cache[string, Analysis]
	wasmSem  chan struct{}
	tidbPool sync.Pool
}

// NewAnalyzer builds an Analyzer with an LRU cache and bounded wazero worker pool.
func NewAnalyzer(cacheSize int, maxWasmWorkers int) (*Analyzer, error) {
	if cacheSize <= 0 {
		cacheSize = 1024
	}
	if maxWasmWorkers <= 0 {
		maxWasmWorkers = runtime.NumCPU()
		if maxWasmWorkers < 2 {
			maxWasmWorkers = 2
		}
		if maxWasmWorkers > 8 {
			maxWasmWorkers = 8
		}
	}
	cache, err := lru.New[string, Analysis](cacheSize)
	if err != nil {
		return nil, fmt.Errorf("init sqlast lru cache: %w", err)
	}
	return &Analyzer{
		cache:   cache,
		wasmSem: make(chan struct{}, maxWasmWorkers),
		tidbPool: sync.Pool{
			New: func() any { return parser.New() },
		},
	}, nil
}

// Warmup pre-compiles and initializes the embedded wasilibs/go-pgquery WASM runtime.
func (a *Analyzer) Warmup() (time.Duration, error) {
	start := time.Now()
	a.wasmSem <- struct{}{}
	_, err := pg_query.Parse("SELECT 1")
	<-a.wasmSem
	return time.Since(start), err
}

// Analyze parses SQL under dialect ("postgresql", "mysql", or "sqlite") and evaluates safety invariants.
func (a *Analyzer) Analyze(rawSQL string, dialect string) Analysis {
	norm := NormalizeDialect(dialect)
	cacheKey := norm + "\x00" + rawSQL
	if cached, ok := a.cache.Get(cacheKey); ok {
		return cached
	}

	var res Analysis
	switch norm {
	case "postgresql":
		res = a.analyzePostgres(rawSQL)
	case "mysql":
		res = a.analyzeMySQL(rawSQL)
	case "sqlite":
		res = a.analyzeSQLite(rawSQL)
	default:
		res = Analysis{IsValid: false, Error: fmt.Sprintf("unsupported SQL dialect %q", dialect)}
	}

	a.cache.Add(cacheKey, res)
	return res
}

// ValidateReadOnly fails closed unless SQL is a single read-only SELECT without side-effects or locking.
func (a *Analyzer) ValidateReadOnly(rawSQL string, dialect string) (Analysis, error) {
	an := a.Analyze(rawSQL, dialect)
	if !an.IsValid {
		return an, berr.New(berr.CodeSQLRejected, an.Error)
	}
	if an.IsMultiple {
		return an, berr.New(berr.CodeSQLRejected, "Multiple SQL statements are not permitted")
	}
	if !an.IsReadOnly {
		if an.HasLockingClause {
			return an, berr.New(berr.CodeSQLRejected, "Row-locking clauses (FOR UPDATE / FOR SHARE) are not permitted in read-only SQL")
		}
		if an.HasSelectInto {
			return an, berr.New(berr.CodeSQLRejected, "SELECT ... INTO / OUTFILE is not permitted")
		}
		if an.HasDataModifyingCTE {
			return an, berr.New(berr.CodeSQLRejected, "Data-modifying CTEs (WITH ... INSERT/UPDATE/DELETE) are not permitted in read-only SQL")
		}
		if len(an.SideEffectFunctions) > 0 {
			return an, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Side-effect functions (%s) are not permitted", strings.Join(an.SideEffectFunctions, ", ")))
		}
		return an, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Statement type %q is not permitted for read-only execution", an.StatementType))
	}
	return an, nil
}

// ValidateSingleWrite fails closed unless SQL is a single INSERT, UPDATE, or DELETE without side-effects.
func (a *Analyzer) ValidateSingleWrite(rawSQL string, dialect string) (Analysis, error) {
	an := a.Analyze(rawSQL, dialect)
	if !an.IsValid {
		return an, berr.New(berr.CodeSQLRejected, an.Error)
	}
	if an.IsMultiple {
		return an, berr.New(berr.CodeSQLRejected, "Multiple SQL statements are not permitted in write execution")
	}
	if len(an.SideEffectFunctions) > 0 {
		return an, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Side-effect functions (%s) are not permitted", strings.Join(an.SideEffectFunctions, ", ")))
	}
	switch an.StatementType {
	case "INSERT", "UPDATE", "DELETE":
		return an, nil
	default:
		return an, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Statement type %q is not permitted for sql-write execution (only INSERT/UPDATE/DELETE)", an.StatementType))
	}
}

func (a *Analyzer) analyzePostgres(rawSQL string) Analysis {
	driverSQL, bindings, err := RewritePlaceholders(rawSQL, "postgresql")
	if err != nil {
		return Analysis{IsValid: false, Error: err.Error()}
	}
	return a.analyzeWithPgQuery(driverSQL, driverSQL, bindings)
}

func (a *Analyzer) analyzeSQLite(rawSQL string) Analysis {
	driverSQL, bindings, err := RewritePlaceholders(rawSQL, "sqlite")
	if err != nil {
		return Analysis{IsValid: false, Error: err.Error()}
	}
	pgCheckSQL, _, err := RewritePlaceholders(rawSQL, "postgresql")
	if err != nil {
		return Analysis{IsValid: false, Error: err.Error()}
	}
	return a.analyzeWithPgQuery(pgCheckSQL, driverSQL, bindings)
}

func (a *Analyzer) analyzeWithPgQuery(pgSyntaxSQL string, driverSQL string, bindings []ParamBinding) Analysis {
	a.wasmSem <- struct{}{}
	tree, err := pg_query.Parse(pgSyntaxSQL)
	<-a.wasmSem
	if err != nil {
		return Analysis{IsValid: false, Error: fmt.Sprintf("PostgreSQL AST parse error: %v", err)}
	}
	if len(tree.Stmts) == 0 {
		return Analysis{IsValid: false, Error: "SQL statement is empty"}
	}
	if len(tree.Stmts) > 1 {
		return Analysis{IsValid: false, IsMultiple: true, Error: "Multiple statements are not permitted"}
	}

	rawStmt := tree.Stmts[0].GetStmt()
	if rawStmt == nil {
		return Analysis{IsValid: false, Error: "Empty AST statement"}
	}

	stmtType := classifyPgStmt(rawStmt)
	res := Analysis{
		IsValid:       true,
		StatementType: stmtType,
		DriverSQL:     driverSQL,
		Bindings:      bindings,
	}

	tableSet := make(map[string]bool)
	sideEffectSet := make(map[string]bool)

	walkPgProto(tree.ProtoReflect(), func(m protoreflect.Message) {
		switch node := m.Interface().(type) {
		case *pg_query_go.RangeVar:
			if node.Relname != "" {
				name := node.Relname
				if node.Schemaname != "" {
					name = node.Schemaname + "." + node.Relname
				}
				tableSet[name] = true
			}
		case *pg_query_go.LockingClause:
			res.HasLockingClause = true
		case *pg_query_go.SelectStmt:
			if node.IntoClause != nil {
				res.HasSelectInto = true
			}
			if node.WhereClause != nil {
				res.HasWhere = true
			}
		case *pg_query_go.UpdateStmt:
			if node.WhereClause != nil {
				res.HasWhere = true
			}
		case *pg_query_go.DeleteStmt:
			if node.WhereClause != nil {
				res.HasWhere = true
			}
		case *pg_query_go.CommonTableExpr:
			if q := node.GetCtequery(); q != nil {
				if q.GetInsertStmt() != nil || q.GetUpdateStmt() != nil || q.GetDeleteStmt() != nil {
					res.HasDataModifyingCTE = true
				}
			}
		case *pg_query_go.FuncCall:
			var parts []string
			for _, fnNode := range node.Funcname {
				if s := fnNode.GetString_(); s != nil && s.Sval != "" {
					parts = append(parts, s.Sval)
				}
			}
			fullName := strings.Join(parts, ".")
			if fullName != "" && isSideEffectFuncName(fullName) {
				sideEffectSet[strings.ToLower(fullName)] = true
			}
		}
	})

	res.Tables = sortedKeys(tableSet)
	res.SideEffectFunctions = sortedKeys(sideEffectSet)
	res.IsReadOnly = res.StatementType == "SELECT" &&
		!res.HasLockingClause &&
		!res.HasSelectInto &&
		!res.HasDataModifyingCTE &&
		len(res.SideEffectFunctions) == 0

	return res
}

func classifyPgStmt(n *pg_query_go.Node) string {
	switch {
	case n.GetSelectStmt() != nil:
		return "SELECT"
	case n.GetInsertStmt() != nil:
		return "INSERT"
	case n.GetUpdateStmt() != nil:
		return "UPDATE"
	case n.GetDeleteStmt() != nil:
		return "DELETE"
	case n.GetCreateStmt() != nil:
		return "CREATE"
	case n.GetDropStmt() != nil:
		return "DROP"
	case n.GetAlterTableStmt() != nil:
		return "ALTER"
	case n.GetTruncateStmt() != nil:
		return "TRUNCATE"
	case n.GetCopyStmt() != nil:
		return "COPY"
	case n.GetDoStmt() != nil:
		return "DO"
	case n.GetCallStmt() != nil:
		return "CALL"
	case n.GetVariableSetStmt() != nil:
		return "SET"
	case n.GetTransactionStmt() != nil:
		return "TRANSACTION"
	default:
		return "OTHER"
	}
}

func walkPgProto(msg protoreflect.Message, visit func(protoreflect.Message)) {
	if !msg.IsValid() {
		return
	}
	visit(msg)
	msg.Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		if fd.Kind() != protoreflect.MessageKind {
			return true
		}
		if fd.IsList() {
			list := v.List()
			for i := 0; i < list.Len(); i++ {
				walkPgProto(list.Get(i).Message(), visit)
			}
			return true
		}
		if fd.IsMap() {
			if fd.MapValue().Kind() == protoreflect.MessageKind {
				v.Map().Range(func(_ protoreflect.MapKey, mv protoreflect.Value) bool {
					walkPgProto(mv.Message(), visit)
					return true
				})
			}
			return true
		}
		walkPgProto(v.Message(), visit)
		return true
	})
}

func (a *Analyzer) analyzeMySQL(rawSQL string) Analysis {
	driverSQL, bindings, err := RewritePlaceholders(rawSQL, "mysql")
	if err != nil {
		return Analysis{IsValid: false, Error: err.Error()}
	}

	p := a.tidbPool.Get().(*parser.Parser)
	stmts, _, parseErr := p.Parse(driverSQL, "", "")
	a.tidbPool.Put(p)

	if parseErr != nil {
		return Analysis{IsValid: false, Error: fmt.Sprintf("MySQL AST parse error: %v", parseErr)}
	}
	if len(stmts) == 0 {
		return Analysis{IsValid: false, Error: "SQL statement is empty"}
	}
	if len(stmts) > 1 {
		return Analysis{IsValid: false, IsMultiple: true, Error: "Multiple statements are not permitted"}
	}

	stmt := stmts[0]
	stmtType := classifyMySQLStmt(stmt)
	res := Analysis{
		IsValid:       true,
		StatementType: stmtType,
		DriverSQL:     driverSQL,
		Bindings:      bindings,
	}

	visitor := &mysqlVisitor{
		tables:      make(map[string]bool),
		sideEffects: make(map[string]bool),
	}
	stmt.Accept(visitor)

	res.HasWhere = visitor.hasWhere
	res.HasLockingClause = visitor.hasLocking
	res.HasSelectInto = visitor.hasSelectInto
	res.Tables = sortedKeys(visitor.tables)
	res.SideEffectFunctions = sortedKeys(visitor.sideEffects)
	res.IsReadOnly = res.StatementType == "SELECT" &&
		!res.HasLockingClause &&
		!res.HasSelectInto &&
		len(res.SideEffectFunctions) == 0

	return res
}

func classifyMySQLStmt(stmt ast.StmtNode) string {
	switch stmt.(type) {
	case *ast.SelectStmt, *ast.SetOprStmt:
		return "SELECT"
	case *ast.InsertStmt:
		return "INSERT"
	case *ast.UpdateStmt:
		return "UPDATE"
	case *ast.DeleteStmt:
		return "DELETE"
	case *ast.DropTableStmt, *ast.DropDatabaseStmt:
		return "DROP"
	case *ast.AlterTableStmt:
		return "ALTER"
	case *ast.CreateTableStmt, *ast.CreateDatabaseStmt:
		return "CREATE"
	case *ast.TruncateTableStmt:
		return "TRUNCATE"
	default:
		return "OTHER"
	}
}

type mysqlVisitor struct {
	tables        map[string]bool
	sideEffects   map[string]bool
	hasWhere      bool
	hasLocking    bool
	hasSelectInto bool
}

func (v *mysqlVisitor) Enter(n ast.Node) (ast.Node, bool) {
	switch node := n.(type) {
	case *ast.TableName:
		if node.Name.O != "" {
			name := node.Name.O
			if node.Schema.O != "" {
				name = node.Schema.O + "." + node.Name.O
			}
			v.tables[name] = true
		}
	case *ast.SelectStmt:
		if node.Where != nil {
			v.hasWhere = true
		}
		if node.LockInfo != nil && node.LockInfo.LockType != ast.SelectLockNone {
			v.hasLocking = true
		}
		if node.SelectIntoOpt != nil {
			v.hasSelectInto = true
		}
	case *ast.UpdateStmt:
		if node.Where != nil {
			v.hasWhere = true
		}
	case *ast.DeleteStmt:
		if node.Where != nil {
			v.hasWhere = true
		}
	case *ast.FuncCallExpr:
		if isSideEffectFuncName(node.FnName.L) {
			v.sideEffects[node.FnName.L] = true
		}
	}
	return n, false
}

func (v *mysqlVisitor) Leave(n ast.Node) (ast.Node, bool) {
	return n, true
}

func sortedKeys(m map[string]bool) []string {
	if len(m) == 0 {
		return nil
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
