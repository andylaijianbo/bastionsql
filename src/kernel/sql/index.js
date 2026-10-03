const { Parser } = require("node-sql-parser");

const WRITE_TYPES = new Set(["insert", "update", "delete", "replace", "drop", "alter", "create", "truncate"]);

function normalizeDialect(dialect) {
  if (!dialect) return "postgresql";
  const d = String(dialect).toLowerCase();
  if (d.includes("pg") || d.includes("postgres")) return "postgresql";
  if (d.includes("my")) return "mysql";
  if (d.includes("transact") || d.includes("mssql") || d.includes("tsql")) return "transactsql";
  return "postgresql";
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
    if (col.expr.type === "aggr_func" || col.expr.type === "function") {
      return col.expr.name ? String(col.expr.name).toLowerCase() : null;
    }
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

function extractPlaceholders(sql) {
  if (!sql) return [];
  const matches = sql.matchAll(/(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)/g);
  const seen = new Set();
  const result = [];
  for (const match of matches) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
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

function analyzeSql(sql, { dialect = "postgresql", operation = "SELECT" } = {}) {
  const normDialect = normalizeDialect(dialect);
  const parser = new Parser();
  let ast;
  try {
    ast = parser.astify(sql, { database: normDialect });
  } catch (err) {
    return {
      dialect: normDialect,
      error: `SQL parse error: ${err.message}`,
      isValid: false
    };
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

  const isWriteStatement = WRITE_TYPES.has((root.type || "").toLowerCase());
  const isReadOnly = !isWriteStatement && !hasDataModifyingCte && statementType === "SELECT";

  let tables = [];
  try {
    const rawTables = parser.tableList(sql, { database: normDialect });
    tables = parseTableList(rawTables);
  } catch {
    tables = [];
  }

  const placeholders = extractPlaceholders(sql);
  const hasWhere = Boolean(root.where);
  const hasWildcard = hasWildcardColumn(root.columns);

  let outputColumns = [];
  if (Array.isArray(root.columns) && !hasWildcard) {
    outputColumns = root.columns.map(extractColumnName).filter(Boolean);
  }

  return {
    dialect: normDialect,
    statementType,
    isReadOnly,
    isMultiple,
    hasDataModifyingCte,
    hasWildcard,
    tables,
    placeholders,
    hasWhere,
    outputColumns,
    isValid: true
  };
}

function validateConsumptionSql(sql, { dialect = "postgresql", operation = "SELECT", params = [], fields = [] } = {}) {
  const errors = [];
  if (!sql || !sql.trim()) {
    errors.push("SQL 必填。");
    return { valid: false, errors, analysis: null };
  }

  const analysis = analyzeSql(sql, { dialect, operation });
  if (!analysis.isValid) {
    errors.push(analysis.error || "SQL 解析失败。");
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

  if (opUpper === "SELECT" && !analysis.isReadOnly) {
    errors.push("声明为 SELECT 的 SQL 语句不允许包含写操作。");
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

  // Output columns contract check
  if (fields && fields.length > 0 && analysis.outputColumns && analysis.outputColumns.length > 0) {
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
  let index = 1;
  const paramMap = [];
  const rewritten = sql.replace(/(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, name) => {
    paramMap.push({ name, position: index });
    if (normDialect === "postgresql") {
      const placeholder = `$${index}`;
      index++;
      return placeholder;
    }
    index++;
    return "?";
  });
  return { sql: rewritten, paramMap };
}

module.exports = {
  analyzeSql,
  validateConsumptionSql,
  rewritePlaceholders,
  extractPlaceholders
};
