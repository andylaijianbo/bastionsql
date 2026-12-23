package sqlast

import (
	"fmt"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	chparser "github.com/AfterShip/clickhouse-sql-parser/parser"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	pg_query_go "github.com/pganalyze/pg_query_go/v6"
	"github.com/pingcap/tidb/pkg/parser"
	"github.com/pingcap/tidb/pkg/parser/ast"
	_ "github.com/pingcap/tidb/pkg/parser/test_driver"
	pg_query "github.com/wasilibs/go-pgquery"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const (
	maxCacheableSQLLen = 256 * 1024
	cacheShards        = 16
)

type Analysis struct {
	sources             sourceReferences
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

var (
	blockedSideEffectFunctions = map[string]bool{
		"pg_sleep": true, "pg_sleep_for": true, "pg_sleep_until": true, "pg_terminate_backend": true,
		"pg_cancel_backend": true, "pg_reload_conf": true, "pg_rotate_logfile": true, "pg_switch_wal": true,
		"pg_logical_emit_message": true, "pg_read_file": true, "pg_read_binary_file": true, "pg_ls_dir": true,
		"pg_stat_file": true, "pg_notify": true, "set_config": true, "nextval": true, "setval": true,
		"query_to_xml": true, "table_to_xml": true, "database_to_xml": true, "schema_to_xml": true, "cursor_to_xml": true,
		"dblink": true, "dblink_exec": true, "lo_import": true, "lo_export": true, "lo_unlink": true,
		"sleep": true, "benchmark": true, "load_file": true, "get_lock": true, "release_lock": true,
		"release_all_locks": true, "is_free_lock": true, "is_used_lock": true, "load_extension": true,
		"fts3_tokenizer": true, "readfile": true, "writefile": true, "edit": true,
		"openrowset": true, "openquery": true, "opendatasource": true, "xp_cmdshell": true,
		"sp_executesql": true, "sp_oacreate": true, "sp_oamethod": true,
		"utl_http": true, "utl_file": true, "utl_smtp": true, "utl_tcp": true,
		"dbms_lock": true, "dbms_pipe": true, "dbms_scheduler": true, "dbms_xmlgen": true, "dbms_cloud": true,
	}
	blockedFuncPrefixes = []string{"lo_", "dblink_", "pg_advisory_", "pg_try_advisory_", "pg_stat_reset", "pg_create_", "pg_drop_",
		"utl_http.", "utl_file.", "utl_smtp.", "utl_tcp.", "dbms_lock.", "dbms_pipe.", "dbms_scheduler.", "dbms_xmlgen.", "dbms_cloud."}
)

func isSideEffectFuncName(name string) bool {
	fn := strings.ToLower(strings.TrimSpace(name))
	for _, p := range blockedFuncPrefixes {
		if strings.HasPrefix(fn, p) {
			return true
		}
	}
	if idx := strings.LastIndexByte(fn, '.'); idx >= 0 {
		fn = fn[idx+1:]
	}
	if blockedSideEffectFunctions[fn] {
		return true
	}
	for _, p := range blockedFuncPrefixes {
		if strings.HasPrefix(fn, p) {
			return true
		}
	}
	return false
}

type analysisKey struct {
	dialect uint8
	sql     string
}
type cacheEntry struct {
	res Analysis
	ref atomic.Bool
}
type cacheShard struct {
	mu       sync.RWMutex
	items    map[analysisKey]*cacheEntry
	ring     []analysisKey
	pos, cap int
}
type inflightCall struct {
	done chan struct{}
	res  Analysis
}
type Analyzer struct {
	shards   [cacheShards]cacheShard
	wasmSem  chan struct{}
	tidbPool sync.Pool
	sfMu     sync.Mutex
	inflight map[analysisKey]*inflightCall
}

func NewAnalyzer(cacheSize, maxWasmWorkers int) (*Analyzer, error) {
	if cacheSize <= 0 {
		cacheSize = 1024
	}
	if maxWasmWorkers <= 0 {
		maxWasmWorkers = min(max(runtime.NumCPU(), 2), 8)
	}
	perShard := max((cacheSize+cacheShards-1)/cacheShards, 8)
	a := &Analyzer{
		wasmSem:  make(chan struct{}, maxWasmWorkers),
		inflight: make(map[analysisKey]*inflightCall),
		tidbPool: sync.Pool{New: func() any { return parser.New() }},
	}
	for i := range a.shards {
		a.shards[i] = cacheShard{items: make(map[analysisKey]*cacheEntry, perShard), ring: make([]analysisKey, perShard), cap: perShard}
	}
	return a, nil
}

func (a *Analyzer) Warmup() (time.Duration, error) {
	start := time.Now()
	a.wasmSem <- struct{}{}
	defer func() { <-a.wasmSem }()
	_, err := pg_query.Parse("SELECT 1")
	return time.Since(start), err
}

func dialectID(norm string) uint8 {
	switch norm {
	case "postgresql":
		return 1
	case "mysql":
		return 2
	case "sqlite":
		return 3
	case "clickhouse":
		return 4
	case "trino":
		return 5
	case "sqlserver":
		return 6
	case "oracle":
		return 7
	}
	return 0
}

func shardIdx(s string) int {
	var h uint32 = 2166136261
	for i := 0; i < min(len(s), 128); i++ {
		h = (h ^ uint32(s[i])) * 16777619
	}
	return int(h & (cacheShards - 1))
}

func (a *Analyzer) cacheGet(key analysisKey) (Analysis, bool) {
	sh := &a.shards[shardIdx(key.sql)]
	sh.mu.RLock()
	ent, ok := sh.items[key]
	if ok {
		if !ent.ref.Load() {
			ent.ref.Store(true)
		}
		res := ent.res
		sh.mu.RUnlock()
		return res, true
	}
	sh.mu.RUnlock()
	return Analysis{}, false
}

func (a *Analyzer) cachePut(key analysisKey, res Analysis) {
	if !res.IsValid || len(key.sql) > maxCacheableSQLLen {
		return
	}
	sh := &a.shards[shardIdx(key.sql)]
	sh.mu.Lock()
	if ent, exists := sh.items[key]; exists {
		ent.res = res
		ent.ref.Store(true)
		sh.mu.Unlock()
		return
	}
	for i := 0; i < sh.cap*2; i++ {
		old := sh.ring[sh.pos]
		if old.sql == "" {
			break
		}
		if ent, ok := sh.items[old]; ok && ent.ref.Load() {
			ent.ref.Store(false)
			sh.pos = (sh.pos + 1) % sh.cap
			continue
		}
		delete(sh.items, old)
		break
	}
	if old := sh.ring[sh.pos]; old.sql != "" {
		delete(sh.items, old)
	}
	sh.ring[sh.pos] = key
	sh.pos = (sh.pos + 1) % sh.cap
	ent := &cacheEntry{res: res}
	ent.ref.Store(true)
	sh.items[key] = ent
	sh.mu.Unlock()
}

func (a *Analyzer) Analyze(rawSQL, dialect string) Analysis {
	norm := NormalizeDialect(dialect)
	did := dialectID(norm)
	if did == 0 {
		return Analysis{Error: fmt.Sprintf("unsupported SQL dialect %q", dialect)}
	}
	key := analysisKey{dialect: did, sql: rawSQL}
	if cached, ok := a.cacheGet(key); ok {
		return cached
	}
	a.sfMu.Lock()
	if call, ok := a.inflight[key]; ok {
		a.sfMu.Unlock()
		<-call.done
		return call.res
	}
	call := &inflightCall{done: make(chan struct{})}
	a.inflight[key] = call
	a.sfMu.Unlock()

	var res Analysis
	defer func() {
		if r := recover(); r != nil {
			res = Analysis{Error: fmt.Sprintf("SQL analysis panic: %v", r)}
		}
		call.res = res
		a.sfMu.Lock()
		delete(a.inflight, key)
		a.sfMu.Unlock()
		close(call.done)
	}()

	switch norm {
	case "postgresql":
		if drv, _, b, err := scanAndRewrite(rawSQL, "postgresql", false); err != nil {
			res = Analysis{Error: err.Error()}
		} else {
			res = a.analyzeWithPgQuery(drv, drv, b)
		}
	case "sqlite":
		if drv, pg, b, err := scanAndRewrite(rawSQL, "sqlite", true); err != nil {
			res = Analysis{Error: err.Error()}
		} else {
			res = a.analyzeWithPgQuery(pg, drv, b)
		}
	case "mysql":
		res = a.analyzeMySQL(rawSQL)
	case "clickhouse":
		res = a.analyzeClickHouse(rawSQL)
	case "trino":
		res = a.analyzeTrino(rawSQL)
	case "sqlserver":
		res = a.analyzeSQLServer(rawSQL)
	case "oracle":
		res = a.analyzeOracle(rawSQL)
	}
	a.cachePut(key, res)
	return res
}

func checkCommonUnsafe(an Analysis, mode string) error {
	if !an.IsValid {
		return berr.New(berr.CodeSQLRejected, an.Error)
	}
	if an.IsMultiple {
		return berr.New(berr.CodeSQLRejected, "Multiple SQL statements are not permitted")
	}
	if an.HasSelectInto {
		return berr.New(berr.CodeSQLRejected, "SELECT ... INTO / OUTFILE is not permitted")
	}
	if an.HasDataModifyingCTE {
		return berr.New(berr.CodeSQLRejected, fmt.Sprintf("Data-modifying CTEs are not permitted in %s", mode))
	}
	if len(an.SideEffectFunctions) > 0 {
		return berr.New(berr.CodeSQLRejected, fmt.Sprintf("Side-effect functions (%s) are not permitted", strings.Join(an.SideEffectFunctions, ", ")))
	}
	return nil
}

func (a *Analyzer) ValidateReadOnly(rawSQL, dialect string) (Analysis, error) {
	an := a.Analyze(rawSQL, dialect)
	if err := checkCommonUnsafe(an, "read-only SQL"); err != nil {
		return an, err
	}
	if an.HasLockingClause {
		return an, berr.New(berr.CodeSQLRejected, "Row-locking clauses (FOR UPDATE / FOR SHARE) are not permitted in read-only SQL")
	}
	if !an.IsReadOnly {
		return an, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Statement type %q is not permitted for read-only execution", an.StatementType))
	}
	return an, nil
}

func (a *Analyzer) ValidateSingleWrite(rawSQL, dialect string) (Analysis, error) {
	an := a.Analyze(rawSQL, dialect)
	if err := checkCommonUnsafe(an, "write execution"); err != nil {
		return an, err
	}
	switch an.StatementType {
	case "INSERT", "UPDATE", "DELETE":
		return an, nil
	default:
		return an, berr.New(berr.CodeSQLRejected, fmt.Sprintf("Statement type %q is not permitted for sql-write execution (only INSERT/UPDATE/DELETE)", an.StatementType))
	}
}

func (a *Analyzer) analyzeWithPgQuery(pgSyntaxSQL, driverSQL string, bindings []ParamBinding, includeCatalog ...bool) Analysis {
	withCatalog := len(includeCatalog) > 0 && includeCatalog[0]
	a.wasmSem <- struct{}{}
	tree, err := func() (*pg_query_go.ParseResult, error) {
		defer func() { <-a.wasmSem }()
		return pg_query.Parse(pgSyntaxSQL)
	}()
	if err != nil {
		return Analysis{Error: fmt.Sprintf("PostgreSQL AST parse error: %v", err)}
	}
	if len(tree.Stmts) == 0 {
		return Analysis{Error: "SQL statement is empty"}
	}
	if len(tree.Stmts) > 1 {
		return Analysis{IsMultiple: true, Error: "Multiple statements are not permitted"}
	}
	rawStmt := tree.Stmts[0].GetStmt()
	if rawStmt == nil {
		return Analysis{Error: "Empty AST statement"}
	}
	res := Analysis{IsValid: true, StatementType: classifyPgStmt(rawStmt), DriverSQL: driverSQL, Bindings: bindings, HasWhere: pgTopLevelHasWhere(rawStmt)}
	tableSet, cteNames, sideEffectSet := map[string]bool{}, map[string]bool{}, map[string]bool{}
	walkPgProto(tree.ProtoReflect(), func(m protoreflect.Message) {
		res.sources.visitPG(m)
		switch node := m.Interface().(type) {
		case *pg_query_go.RangeVar:
			if node.Relname != "" {
				name := node.Relname
				if node.Schemaname != "" {
					name = node.Schemaname + "." + node.Relname
				}
				if withCatalog && node.Catalogname != "" {
					name = node.Catalogname + "." + name
				}
				tableSet[name] = true
			}
		case *pg_query_go.LockingClause:
			res.HasLockingClause = true
		case *pg_query_go.SelectStmt:
			if node.IntoClause != nil {
				res.HasSelectInto = true
			}
		case *pg_query_go.CommonTableExpr:
			if node.Ctename != "" {
				cteNames[strings.ToLower(node.Ctename)] = true
			}
			if q := node.GetCtequery(); q != nil && q.GetSelectStmt() == nil {
				res.HasDataModifyingCTE = true
			}
		case *pg_query_go.FuncCall:
			var parts []string
			for _, fnNode := range node.Funcname {
				if s := fnNode.GetString_(); s != nil && s.Sval != "" {
					parts = append(parts, s.Sval)
				}
			}
			if fullName := strings.Join(parts, "."); fullName != "" && isSideEffectFuncName(fullName) {
				sideEffectSet[strings.ToLower(fullName)] = true
			}
		}
	})
	stripCTEs(tableSet, cteNames)
	res.Tables, res.SideEffectFunctions = sortedKeys(tableSet), sortedKeys(sideEffectSet)
	res.IsReadOnly = res.StatementType == "SELECT" && !res.HasLockingClause && !res.HasSelectInto && !res.HasDataModifyingCTE && len(res.SideEffectFunctions) == 0
	return res
}

func pgTopLevelHasWhere(n *pg_query_go.Node) bool {
	if s := n.GetSelectStmt(); s != nil {
		return s.WhereClause != nil
	}
	if u := n.GetUpdateStmt(); u != nil {
		return u.WhereClause != nil
	}
	if d := n.GetDeleteStmt(); d != nil {
		return d.WhereClause != nil
	}
	return false
}

func classifyPgStmt(n *pg_query_go.Node) string {
	checks := []struct {
		ok bool
		t  string
	}{
		{n.GetSelectStmt() != nil, "SELECT"}, {n.GetInsertStmt() != nil, "INSERT"},
		{n.GetUpdateStmt() != nil, "UPDATE"}, {n.GetDeleteStmt() != nil, "DELETE"},
		{n.GetCreateStmt() != nil, "CREATE"}, {n.GetDropStmt() != nil, "DROP"},
		{n.GetAlterTableStmt() != nil, "ALTER"}, {n.GetTruncateStmt() != nil, "TRUNCATE"},
		{n.GetCopyStmt() != nil, "COPY"}, {n.GetDoStmt() != nil, "DO"},
		{n.GetCallStmt() != nil, "CALL"}, {n.GetVariableSetStmt() != nil, "SET"},
		{n.GetTransactionStmt() != nil, "TRANSACTION"},
	}
	for _, c := range checks {
		if c.ok {
			return c.t
		}
	}
	return "OTHER"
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
			for i, l := 0, v.List(); i < l.Len(); i++ {
				walkPgProto(l.Get(i).Message(), visit)
			}
			return true
		}
		if fd.IsMap() {
			if fd.MapValue().Kind() == protoreflect.MessageKind {
				v.Map().Range(func(_ protoreflect.MapKey, mv protoreflect.Value) bool { walkPgProto(mv.Message(), visit); return true })
			}
			return true
		}
		walkPgProto(v.Message(), visit)
		return true
	})
}

func (a *Analyzer) analyzeMySQL(rawSQL string) Analysis {
	driverSQL, _, bindings, err := scanAndRewrite(rawSQL, "mysql", false)
	if err != nil {
		return Analysis{Error: err.Error()}
	}
	p := a.tidbPool.Get().(*parser.Parser)
	stmts, _, parseErr := p.Parse(driverSQL, "", "")
	a.tidbPool.Put(p)
	if parseErr != nil {
		return Analysis{Error: fmt.Sprintf("MySQL AST parse error: %v", parseErr)}
	}
	if len(stmts) == 0 {
		return Analysis{Error: "SQL statement is empty"}
	}
	if len(stmts) > 1 {
		return Analysis{IsMultiple: true, Error: "Multiple statements are not permitted"}
	}
	stmt := stmts[0]
	v := &mysqlVisitor{tables: map[string]bool{}, cteNames: map[string]bool{}, sideEffects: map[string]bool{}}
	stmt.Accept(v)
	stripCTEs(v.tables, v.cteNames)
	stmtType, hasWhere := classifyMySQLStmt(stmt)
	sideEffects := sortedKeys(v.sideEffects)
	return Analysis{
		IsValid: true, StatementType: stmtType, DriverSQL: driverSQL, Bindings: bindings, HasWhere: hasWhere,
		HasLockingClause: v.hasLocking, HasSelectInto: v.hasSelectInto, HasDataModifyingCTE: v.hasModifyingCTE,
		Tables: sortedKeys(v.tables), sources: v.sources, SideEffectFunctions: sideEffects,
		IsReadOnly: stmtType == "SELECT" && !v.hasLocking && !v.hasSelectInto && !v.hasModifyingCTE && !v.hasSessionMut && len(sideEffects) == 0,
	}
}

// analyzeClickHouse validates ClickHouse SQL with the ClickHouse grammar.
// Only SELECT is accepted. Table functions are rejected unless they are the
// bounded generators below, the system database is off limits to consumers,
// and FORMAT/SETTINGS clauses are rejected because the read executor wraps the
// statement in a subquery.
func (a *Analyzer) analyzeClickHouse(rawSQL string) Analysis {
	driverSQL, _, bindings, err := scanAndRewrite(rawSQL, "clickhouse", false)
	if err != nil {
		return Analysis{Error: err.Error()}
	}
	stmts, parseErr := chparser.NewParser(driverSQL).ParseStmts()
	if parseErr != nil {
		return Analysis{Error: fmt.Sprintf("ClickHouse AST parse error: %v", parseErr)}
	}
	if len(stmts) == 0 {
		return Analysis{Error: "SQL statement is empty"}
	}
	if len(stmts) > 1 {
		return Analysis{IsMultiple: true, Error: "Multiple statements are not permitted"}
	}
	if _, ok := stmts[0].(*chparser.SelectQuery); !ok {
		return Analysis{StatementType: "OTHER", DriverSQL: driverSQL, Bindings: bindings, Error: "Only SELECT statements are permitted for ClickHouse read execution"}
	}
	tables, ctes, sideEffects := map[string]bool{}, map[string]bool{}, map[string]bool{}
	hasWhere, unsafe := false, ""
	chparser.Walk(stmts[0], func(node chparser.Expr) bool {
		switch n := node.(type) {
		case *chparser.TableIdentifier:
			if n.Table == nil || n.Table.Name == "" {
				return true
			}
			if n.Database != nil && strings.EqualFold(n.Database.Name, "system") {
				unsafe = fmt.Sprintf("ClickHouse system database is not permitted: %s.%s", n.Database.Name, n.Table.Name)
				return false
			}
			name := n.Table.Name
			if n.Database != nil && n.Database.Name != "" {
				name = n.Database.Name + "." + name
			}
			tables[name] = true
		case *chparser.TableFunctionExpr:
			name := chIdentName(n.Name)
			if !isAllowedClickHouseTableFunction(name) {
				if name == "" {
					name = "table_function"
				}
				sideEffects[name] = true
			}
		case *chparser.FunctionExpr:
			if n.Name != nil && isClickHouseSideEffectFunction(n.Name.Name) {
				sideEffects[n.Name.Name] = true
			}
		case *chparser.CTEStmt:
			if name := chIdentName(n.Expr); name != "" {
				ctes[strings.ToLower(name)] = true
			}
		case *chparser.WhereClause:
			hasWhere = true
		case *chparser.SelectQuery:
			if unsafe == "" && n.Settings != nil {
				unsafe = "ClickHouse SETTINGS clauses are not permitted in consumer SQL"
			}
			if unsafe == "" && n.Format != nil {
				unsafe = "ClickHouse FORMAT clauses are not permitted in consumer SQL"
			}
		}
		return true
	})
	if unsafe != "" {
		return Analysis{Error: unsafe}
	}
	stripCTEs(tables, ctes)
	res := Analysis{
		IsValid: true, StatementType: "SELECT", DriverSQL: driverSQL, Bindings: bindings,
		HasWhere: hasWhere, Tables: sortedKeys(tables), SideEffectFunctions: sortedKeys(sideEffects),
		IsReadOnly: len(sideEffects) == 0,
	}
	res.sources.complex = true
	for _, name := range res.Tables {
		schema, table := splitTableName(name)
		res.sources.relations = append(res.sources.relations, relationName{schema: schema, table: table})
	}
	return res
}

func chIdentName(e chparser.Expr) string {
	switch n := e.(type) {
	case *chparser.Ident:
		return n.Name
	case *chparser.NestedIdentifier:
		if n.Ident != nil {
			if n.DotIdent != nil {
				return n.Ident.Name + "." + n.DotIdent.Name
			}
			return n.Ident.Name
		}
	}
	return ""
}

func splitTableName(name string) (string, string) {
	if i := strings.IndexByte(name, '.'); i >= 0 {
		return name[:i], name[i+1:]
	}
	return "", name
}

func isAllowedClickHouseTableFunction(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "numbers", "numbers_mt", "zeros", "ones":
		return true
	}
	return false
}

func isClickHouseSideEffectFunction(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "sleep", "sleepeachrow", "file", "url", "urlcluster", "remote", "remotesecure",
		"cluster", "clusterallreplicas", "s3", "s3cluster", "hdfs", "hdfscluster",
		"jdbc", "mysql", "postgresql", "sqlite", "odbc", "mongodb", "redis",
		"executable", "input", "azureblobstorage", "cos", "oss", "gcs",
		"iceberg", "deltalake", "hudi", "merge", "dictionary",
		"dictget", "dictgetordefault", "dictgethierarchy", "dictisin", "dicthas",
		"dictgetchildren", "dictgetdescendants":
		return true
	}
	return false
}

func (a *Analyzer) analyzeSQLServer(rawSQL string) Analysis {
	driverSQL, pgSQL, bindings, err := scanAndRewrite(rawSQL, "sqlserver", true)
	if err != nil {
		return Analysis{Error: err.Error()}
	}
	res := a.analyzeWithPgQuery(pgSQL, driverSQL, bindings, true)
	if !res.IsValid {
		return res
	}
	for _, table := range res.Tables {
		first := strings.ToLower(strings.SplitN(table, ".", 2)[0])
		switch first {
		case "sys", "master", "msdb", "tempdb":
			return Analysis{Error: fmt.Sprintf("SQL Server system tables are not permitted in consumer SQL: %s", table)}
		}
	}
	return res
}

func (a *Analyzer) analyzeOracle(rawSQL string) Analysis {
	driverSQL, pgSQL, bindings, err := scanAndRewrite(rawSQL, "oracle", true)
	if err != nil {
		return Analysis{Error: err.Error()}
	}
	res := a.analyzeWithPgQuery(pgSQL, driverSQL, bindings, true)
	if !res.IsValid {
		return res
	}
	for _, table := range res.Tables {
		first := strings.ToLower(strings.SplitN(table, ".", 2)[0])
		switch first {
		case "sys", "system":
			return Analysis{Error: fmt.Sprintf("Oracle system schemas are not permitted in consumer SQL: %s", table)}
		}
	}
	return res
}

func (a *Analyzer) analyzeTrino(rawSQL string) Analysis {
	driverSQL, pgSQL, bindings, err := scanAndRewrite(rawSQL, "trino", true)
	if err != nil {
		return Analysis{Error: err.Error()}
	}
	res := a.analyzeWithPgQuery(pgSQL, driverSQL, bindings, true)
	if !res.IsValid {
		return res
	}
	for _, table := range res.Tables {
		lower := strings.ToLower(table)
		if lower == "system" || strings.HasPrefix(lower, "system.") {
			return Analysis{Error: fmt.Sprintf("Trino system tables are not permitted in consumer SQL: %s", table)}
		}
	}
	return res
}

func classifyMySQLStmt(stmt ast.StmtNode) (string, bool) {
	switch s := stmt.(type) {
	case *ast.SelectStmt:
		return "SELECT", s.Where != nil
	case *ast.SetOprStmt:
		return "SELECT", false
	case *ast.InsertStmt:
		if s.IsReplace {
			return "REPLACE", false
		}
		return "INSERT", false
	case *ast.UpdateStmt:
		return "UPDATE", s.Where != nil
	case *ast.DeleteStmt:
		return "DELETE", s.Where != nil
	case *ast.DropTableStmt, *ast.DropDatabaseStmt:
		return "DROP", false
	case *ast.AlterTableStmt:
		return "ALTER", false
	case *ast.CreateTableStmt, *ast.CreateDatabaseStmt:
		return "CREATE", false
	case *ast.TruncateTableStmt:
		return "TRUNCATE", false
	}
	return "OTHER", false
}

type mysqlVisitor struct {
	sources                                                   sourceReferences
	tables, cteNames, sideEffects                             map[string]bool
	hasLocking, hasSelectInto, hasModifyingCTE, hasSessionMut bool
}

func (v *mysqlVisitor) Enter(n ast.Node) (ast.Node, bool) {
	v.sources.visitMySQL(n)
	switch node := n.(type) {
	case *ast.TableName:
		if node.Name.O != "" {
			name := node.Name.O
			if node.Schema.O != "" {
				name = node.Schema.O + "." + node.Name.O
			}
			v.tables[name] = true
		}
	case *ast.CommonTableExpression:
		if node.Name.O != "" {
			v.cteNames[strings.ToLower(node.Name.O)] = true
		}
	case *ast.SelectStmt:
		if node.LockInfo != nil && node.LockInfo.LockType != ast.SelectLockNone {
			v.hasLocking = true
		}
		if node.SelectIntoOpt != nil {
			v.hasSelectInto = true
		}
	case *ast.VariableExpr:
		if !node.IsSystem && node.Value != nil {
			v.hasSessionMut = true
		}
	case *ast.FuncCallExpr:
		if isSideEffectFuncName(node.FnName.L) {
			v.sideEffects[node.FnName.L] = true
		}
	}
	return n, false
}
func (v *mysqlVisitor) Leave(n ast.Node) (ast.Node, bool) { return n, true }

func stripCTEs(tables, cteNames map[string]bool) {
	for cte := range cteNames {
		for tbl := range tables {
			if strings.EqualFold(tbl, cte) {
				delete(tables, tbl)
			}
		}
	}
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
