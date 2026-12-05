const { Parser } = require("node-sql-parser");

const SHARED_PARSER = new Parser();
const MAX_ANALYSIS_CACHE = 1024;
const analysisCache = new Map();

const WRITE_TYPES = new Set(["insert", "update", "delete", "replace", "drop", "alter", "create", "truncate"]);

const SIDE_EFFECT_FN_REGEX = /\b(pg_sleep|pg_terminate_backend|pg_cancel_backend|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|pg_advisory_lock|pg_advisory_xact_lock|pg_try_advisory_lock|set_config|nextval|setval|dblink|dblink_exec|lo_import|lo_export|lo_unlink|lo_[a-zA-Z0-9_]+|dblink_[a-zA-Z0-9_]+|benchmark|load_file|get_lock|release_lock|is_free_lock|is_used_lock)\s*\(/i;
const LOCKING_READ_REGEX = /\bFOR\s+(UPDATE|SHARE|KEY\s+SHARE|NO\s+KEY\s+UPDATE)\b/i;
const SELECT_INTO_REGEX = /\bSELECT\b[\s\S]+?\bINTO\b\s+(?:(?:OUTFILE|DUMPFILE)\s+|(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?([a-zA-Z0-9_".]+))/i;
const DOLLAR_TAG_RE = /\$([a-zA-Z0-9_]*)\$/y;

function normalizeDialect(dialect) {
  if (!dialect) return "postgresql";
  const d = String(dialect).toLowerCase().trim();
  if (d === "postgresql" || d === "postgres" || d === "pg") return "postgresql";
  if (d === "mysql") return "mysql";
  if (d === "transactsql" || d === "mssql" || d === "tsql") return "transactsql";
  return d;
}

function isSupportedDialect(normDialect) {
  return normDialect === "postgresql" || normDialect === "mysql" || normDialect === "transactsql";
}

function scanSql(sql, dialect = "postgresql") {
  if (!sql) return [];
  const normDialect = normalizeDialect(dialect);
  const backslashInStrings = normDialect === "mysql";
  const segments = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    // 1. Line comment: --
    if (ch === "-" && next === "-") {
      let j = i + 2;
      while (j < len && sql[j] !== "\n") {
        j++;
      }
      if (j < len && sql[j] === "\n") j++;
      segments.push({ type: "comment", value: sql.slice(i, j) });
      i = j;
      continue;
    }

    // 2. Block comment: /* ... */
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j < len - 1 && !(sql[j] === "*" && sql[j + 1] === "/")) {
        j++;
      }
      j = Math.min(len, j + 2);
      segments.push({ type: "comment", value: sql.slice(i, j) });
      i = j;
      continue;
    }

    // 3. Single quote string: '...' (backslash escapes apply to MySQL or PG E'...')
    if (ch === "'") {
      const allowBackslash =
        backslashInStrings || (i > 0 && (sql[i - 1] === "E" || sql[i - 1] === "e") && (i === 1 || !/[A-Za-z0-9_]/.test(sql[i - 2])));
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
          } else {
            j++;
            break;
          }
        } else if (allowBackslash && sql[j] === "\\" && j + 1 < len) {
          j += 2;
        } else {
          j++;
        }
      }
      segments.push({ type: "string", value: sql.slice(i, j) });
      i = j;
      continue;
    }

    // 4. Double quote identifier: "..."
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            j += 2;
          } else {
            j++;
            break;
          }
        } else {
          j++;
        }
      }
      segments.push({ type: "identifier", value: sql.slice(i, j) });
      i = j;
      continue;
    }

    // 5. Backtick identifier: `...`
    if (ch === "`") {
      let j = i + 1;
      while (j < len && sql[j] !== "`") {
        j++;
      }
      if (j < len) j++;
      segments.push({ type: "identifier", value: sql.slice(i, j) });
      i = j;
      continue;
    }

    // 6. Dollar quote: $tag$...$tag$
    if (ch === "$") {
      DOLLAR_TAG_RE.lastIndex = i;
      const match = DOLLAR_TAG_RE.exec(sql);
      if (match) {
        const tag = match[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx !== -1) {
          const end = closeIdx + tag.length;
          segments.push({ type: "dollar", value: sql.slice(i, end) });
          i = end;
          continue;
        }
      }
    }

    // 7. Double colon cast: ::type
    if (ch === ":" && next === ":") {
      let j = i + 2;
      while (j < len && /[a-zA-Z0-9_]/.test(sql[j])) {
        j++;
      }
      segments.push({ type: "cast", value: sql.slice(i, j) });
      i = j;
      continue;
    }

    // 8. Placeholder: :param
    if (ch === ":" && /[a-zA-Z_]/.test(next || "")) {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_]/.test(sql[j])) {
        j++;
      }
      const name = sql.slice(i + 1, j);
      segments.push({ type: "placeholder", name, value: sql.slice(i, j) });
      i = j;
      continue;
    }

    // 9. Accumulate code
    let j = i + 1;
    while (j < len) {
      const c = sql[j];
      const n = sql[j + 1];
      if (
        (c === "-" && n === "-") ||
        (c === "/" && n === "*") ||
        c === "'" ||
        c === '"' ||
        c === "`" ||
        c === "$" ||
        c === ":"
      ) {
        break;
      }
      j++;
    }
    segments.push({ type: "code", value: sql.slice(i, j) });
    i = j;
  }
  return segments;
}

function extractColumnName(col) {
  if (!col) return null;
  if (col.as) return String(col.as);
  if (col.expr) {
    if (col.expr.type === "column_ref") {
      if (col.expr.column === "*") return "*";
      if (typeof col.expr.column === "string") return col.expr.column;
      if (col.expr.column && col.expr.column.expr && col.expr.column.expr.value) {
        return String(col.expr.column.expr.value);
      }
    }
    // Functions or aggregations without an AS alias cannot reliably resolve column name statically
    return null;
  }
  return null;
}

function hasWildcardColumn(columns) {
  if (!Array.isArray(columns)) return false;
  return columns.some((col) => {
    if (col.expr && col.expr.type === "column_ref" && col.expr.column === "*") return true;
    if (col.column === "*") return true;
    return false;
  });
}

function extractPlaceholders(sql, dialect = "postgresql") {
  if (!sql) return [];
  const segments = scanSql(sql, dialect);
  const seen = new Set();
  const result = [];
  for (const seg of segments) {
    if (seg.type === "placeholder") {
      if (!seen.has(seg.name)) {
        seen.add(seg.name);
        result.push(seg.name);
      }
    }
  }
  return result;
}

function parseTableList(rawTables) {
  if (!Array.isArray(rawTables)) return [];
  const result = [];
  for (const entry of rawTables) {
    const parts = entry.split("::");
    if (parts.length >= 3) {
      const db = parts[1];
      const table = parts[2];
      if (db && db !== "null") {
        result.push(`${db}.${table}`);
      } else {
        result.push(table);
      }
    } else {
      result.push(entry);
    }
  }
  return [...new Set(result)];
}

function getStrippedSql(segments) {
  return segments
    .map((s) => {
      if (s.type === "string" || s.type === "dollar") {
        return " '' ";
      }
      if (s.type === "comment") {
        return " ";
      }
      return s.value;
    })
    .join("");
}

function cloneAnalysisResult(entry) {
  return {
    ...entry,
    ...(entry.sideEffectFunctions ? { sideEffectFunctions: entry.sideEffectFunctions.slice() } : {}),
    ...(entry.tables ? { tables: entry.tables.slice() } : {}),
    ...(entry.placeholders ? { placeholders: entry.placeholders.slice() } : {}),
    ...(entry.outputColumns ? { outputColumns: entry.outputColumns.slice() } : {})
  };
}

function analyzeSql(sql, { dialect = "postgresql", operation = "SELECT" } = {}) {
  const normDialect = normalizeDialect(dialect);
  if (!isSupportedDialect(normDialect)) {
    return {
      dialect: normDialect,
      error: `Unsupported or unregistered SQL dialect: ${normDialect}`,
      isValid: false
    };
  }

  const cacheKey = `${normDialect}\u0000${operation || ""}\u0000${sql || ""}`;
  const cached = analysisCache.get(cacheKey);
  if (cached) {
    analysisCache.delete(cacheKey);
    analysisCache.set(cacheKey, cached);
    return cloneAnalysisResult(cached);
  }

  // Scan segments to detect non-read-only constructs on stripped SQL (ignoring literals & comments)
  const segments = scanSql(sql, normDialect);
  const strippedSql = getStrippedSql(segments);

  // Check FOR UPDATE / FOR SHARE
  const hasLockingRead = LOCKING_READ_REGEX.test(strippedSql);

  // Check SELECT ... INTO
  const hasSelectIntoRegex = SELECT_INTO_REGEX.test(strippedSql);

  // Check side-effect functions
  const sideEffectMatches = [];
  const sideMatch = strippedSql.match(SIDE_EFFECT_FN_REGEX);
  if (sideMatch) {
    sideEffectMatches.push(sideMatch[1]);
  }
  const hasSideEffectFunctions = sideEffectMatches.length > 0;

  const placeholders = [];
  const seenPlaceholders = new Set();
  for (const seg of segments) {
    if (seg.type === "placeholder" && !seenPlaceholders.has(seg.name)) {
      seenPlaceholders.add(seg.name);
      placeholders.push(seg.name);
    }
  }

  let ast;
  try {
    ast = SHARED_PARSER.astify(sql, { database: normDialect });
  } catch (err) {
    // If AST parsing failed due to FOR UPDATE or other constructs we recognize
    const errResult = {
      dialect: normDialect,
      statementType: (operation || "SELECT").toUpperCase(),
      isReadOnly: false,
      isMultiple: false,
      hasDataModifyingCte: false,
      hasSelectInto: hasSelectIntoRegex,
      hasLockingRead,
      hasSideEffectFunctions,
      sideEffectFunctions: sideEffectMatches,
      hasWildcard: false,
      tables: [],
      placeholders,
      hasWhere: false,
      outputColumns: [],
      outputColumnsResolved: false,
      error: `SQL parse error: ${err.message}`,
      isValid: false
    };
    return errResult;
  }

  const isMultiple = Array.isArray(ast) && ast.length > 1;
  const root = Array.isArray(ast) ? ast[0] : ast;
  if (!root) {
    return {
      dialect: normDialect,
      error: "Empty SQL statement",
      isValid: false
    };
  }

  const statementType = (root.type || "").toUpperCase();
  let hasDataModifyingCte = false;
  if (Array.isArray(root.with)) {
    for (const cte of root.with) {
      if (cte && cte.stmt && WRITE_TYPES.has((cte.stmt.type || "").toLowerCase())) {
        hasDataModifyingCte = true;
        break;
      }
    }
  }

  const hasSelectInto =
    statementType === "SELECT" &&
    (hasSelectIntoRegex || Boolean(root.into && (root.into.table || (root.into.position !== null && root.into.position !== undefined))));

  const isWriteStatement = WRITE_TYPES.has((root.type || "").toLowerCase());
  const isReadOnly =
    !isWriteStatement &&
    !hasDataModifyingCte &&
    !hasSelectInto &&
    !hasLockingRead &&
    !hasSideEffectFunctions &&
    statementType === "SELECT";

  let tables = [];
  try {
    const rawTables = SHARED_PARSER.tableList(sql, { database: normDialect });
    tables = parseTableList(rawTables);
  } catch {
    tables = [];
  }

  const hasWhere = Boolean(root.where);
  const hasWildcard = hasWildcardColumn(root.columns);

  let outputColumns = [];
  let outputColumnsResolved = true;
  if (Array.isArray(root.columns) && !hasWildcard) {
    for (const col of root.columns) {
      const colName = extractColumnName(col);
      if (colName) {
        outputColumns.push(colName);
      } else {
        outputColumnsResolved = false;
      }
    }
    if (!outputColumnsResolved) {
      outputColumns = [];
    }
  } else if (hasWildcard) {
    outputColumnsResolved = false;
  }

  const result = {
    dialect: normDialect,
    statementType,
    isReadOnly,
    isMultiple,
    hasDataModifyingCte,
    hasSelectInto,
    hasLockingRead,
    hasSideEffectFunctions,
    sideEffectFunctions: sideEffectMatches,
    hasWildcard,
    tables,
    placeholders,
    hasWhere,
    outputColumns,
    outputColumnsResolved,
    isValid: true
  };
  if (analysisCache.size >= MAX_ANALYSIS_CACHE) {
    const oldest = analysisCache.keys().next().value;
    if (oldest !== undefined) analysisCache.delete(oldest);
  }
  analysisCache.set(cacheKey, result);
  return cloneAnalysisResult(result);
}

function validateConsumptionSql(sql, { dialect = "postgresql", operation = "SELECT", params = [], fields = [] } = {}) {
  const errors = [];
  if (!sql || !sql.trim()) {
    errors.push("SQL 必填。");
    return { valid: false, errors, analysis: null };
  }

  const analysis = analyzeSql(sql, { dialect, operation });
  const hasSelectInto = Boolean(analysis.hasSelectInto);
  const hasLockingRead = Boolean(analysis.hasLockingRead);
  const sideEffectMatches = Array.isArray(analysis.sideEffectFunctions) ? analysis.sideEffectFunctions : [];

  if (hasSelectInto) {
    errors.push("SELECT ... INTO 写入新表，消费服务中禁止使用。");
  }

  if (hasLockingRead) {
    errors.push("FOR UPDATE/SHARE 加锁读语句可能导致锁等待，只读消费服务中禁止使用。");
  }

  if (sideEffectMatches.length > 0) {
    errors.push(`SQL 包含具有副作用的数据库函数 (${sideEffectMatches.join(", ")})，只读消费服务中禁止使用。`);
  }

  if (!analysis.isValid) {
    if (!hasLockingRead && !hasSelectInto && sideEffectMatches.length === 0) {
      errors.push(analysis.error || "SQL 解析失败。");
    }
    return { valid: false, errors, analysis };
  }

  if (analysis.isMultiple) {
    errors.push("仅允许执行单个 SQL 语句。");
  }

  const opUpper = (operation || "SELECT").toUpperCase();
  if (analysis.statementType !== opUpper) {
    errors.push(`SQL 语句类型 (${analysis.statementType}) 与声明的操作类型 (${opUpper}) 不一致。`);
  }

  if (analysis.hasDataModifyingCte) {
    errors.push("SQL 包含数据修改 CTE，不允许在只读消费服务中使用。");
  }

  if (analysis.hasSelectInto && !hasSelectInto) {
    errors.push("SELECT ... INTO 写入新表，消费服务中禁止使用。");
  }

  if (analysis.hasLockingRead && !hasLockingRead) {
    errors.push("FOR UPDATE/SHARE 加锁读语句可能导致锁等待，只读消费服务中禁止使用。");
  }

  if (analysis.hasSideEffectFunctions && sideEffectMatches.length === 0) {
    errors.push(`SQL 包含具有副作用的数据库函数 (${analysis.sideEffectFunctions.join(", ")})，只读消费服务中禁止使用。`);
  }

  if (opUpper === "SELECT" && !analysis.isReadOnly) {
    errors.push("声明为 SELECT 的 SQL 语句不允许包含写操作或副作用。");
  }

  // Placeholder validation
  const declaredParamNames = new Set(params.map((p) => p.name));
  const usedParamNames = new Set(analysis.placeholders);

  for (const ph of analysis.placeholders) {
    if (!declaredParamNames.has(ph)) {
      errors.push(`未声明的参数占位符: :${ph}`);
    }
  }

  for (const declared of params) {
    if (declared && declared.name && !usedParamNames.has(declared.name)) {
      errors.push(`参数 ${declared.name} 未在 SQL 中使用。`);
    }
  }

  // Wildcard check
  if (analysis.hasWildcard) {
    errors.push("生产消费禁止使用 SELECT *，必须明确指定返回字段。");
  }

  // Output columns contract check: only perform if statically resolved
  if (analysis.outputColumnsResolved && fields && fields.length > 0 && analysis.outputColumns && analysis.outputColumns.length > 0) {
    const declaredFields = fields.map((f) => f.name);
    const sortedDeclared = [...declaredFields].sort();
    const sortedOutput = [...analysis.outputColumns].sort();
    if (sortedDeclared.join(",") !== sortedOutput.join(",")) {
      errors.push(`SQL 输出列 (${analysis.outputColumns.join(", ")}) 与声明的回传字段 (${declaredFields.join(", ")}) 不一致。`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    analysis
  };
}

function rewritePlaceholders(sql, dialect = "postgresql") {
  const normDialect = normalizeDialect(dialect);
  const segments = scanSql(sql, normDialect);
  let index = 1;
  const paramMap = [];
  let rewritten = "";

  for (const seg of segments) {
    if (seg.type === "placeholder") {
      paramMap.push({ name: seg.name, position: index });
      if (normDialect === "postgresql") {
        rewritten += `$${index}`;
      } else {
        rewritten += "?";
      }
      index++;
    } else {
      rewritten += seg.value;
    }
  }
  return { sql: rewritten, paramMap };
}

module.exports = {
  analyzeSql,
  validateConsumptionSql,
  rewritePlaceholders,
  extractPlaceholders,
  normalizeDialect,
  scanSql
};
