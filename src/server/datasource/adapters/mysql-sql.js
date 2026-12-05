"use strict";

// MySQL-specific SQL scanning and validation for the read-only adapter.
//
// The kernel's explicit MySQL dialect interface (node-sql-parser with
// `database: "mysql"`) provides the read-only analysis. This module adds the
// MySQL lexical rules the generic scanner does not cover: `#` comments, the
// MySQL `--` whitespace rule, backtick identifiers, backslash escapes, and the
// rejection of executable version comments and file/user-variable writes.

const { CODES, KernelError } = require("../../../kernel/errors");
const { analyzeSql, rewritePlaceholders } = require("../../../kernel/sql");
const { validateSingleWriteSql, bindWriteParams } = require("../write.ts");

function sqlRejected(message) {
  return new KernelError(CODES.SQLAPI_SQL_REJECTED, message);
}

function paramInvalid(message) {
  return new KernelError(CODES.SQLAPI_PARAM_INVALID, message);
}

// Scans MySQL text and reports statement structure plus the constructs that
// must never reach the driver. Quoted strings, backtick identifiers, and
// ordinary comments are skipped so their contents can never be mistaken for
// another statement.
function scanMysqlSql(sql) {
  const text = typeof sql === "string" ? sql : "";
  const result = {
    statements: 0,
    executableComment: false,
    intoFile: false,
    intoUserVariable: false,
    lockInShareMode: false,
    loadFile: false,
    error: null
  };
  let index = 0;
  let current = "";
  let hasContent = false;
  const length = text.length;

  const finishStatement = () => {
    if (hasContent && current.trim() !== "") result.statements += 1;
    current = "";
    hasContent = false;
  };

  while (index < length) {
    const ch = text[index];
    const next = text[index + 1];

    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = index + 1;
      let closed = false;
      while (j < length) {
        if (text[j] === "\\" && j + 1 < length) {
          j += 2;
          continue;
        }
        if (text[j] === quote) {
          if (text[j + 1] === quote) {
            j += 2;
            continue;
          }
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) {
        result.error = "unterminated quoted literal";
        return result;
      }
      current += text.slice(index, j);
      hasContent = true;
      index = j;
      continue;
    }

    if (ch === "`") {
      let j = index + 1;
      let closed = false;
      while (j < length) {
        if (text[j] === "`") {
          if (text[j + 1] === "`") {
            j += 2;
            continue;
          }
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) {
        result.error = "unterminated quoted identifier";
        return result;
      }
      current += text.slice(index, j);
      hasContent = true;
      index = j;
      continue;
    }

    if (ch === "#") {
      while (index < length && text[index] !== "\n") index += 1;
      continue;
    }

    if (ch === "-" && next === "-") {
      const after = text[index + 2];
      // MySQL only treats `--` as a comment when followed by whitespace or the
      // end of the line; otherwise it is subtraction.
      if (after === undefined || /\s/.test(after)) {
        while (index < length && text[index] !== "\n") index += 1;
        continue;
      }
    }

    if (ch === "/" && next === "*") {
      if (text[index + 2] === "!" || text[index + 2] === "+") {
        result.executableComment = true;
      }
      const end = text.indexOf("*/", index + 2);
      if (end === -1) {
        result.error = "unterminated block comment";
        return result;
      }
      index = end + 2;
      continue;
    }

    if (ch === ";") {
      finishStatement();
      index += 1;
      continue;
    }

    current += ch;
    if (!/\s/.test(ch)) hasContent = true;
    index += 1;
  }
  finishStatement();

  const stripped = text.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*/g, " ");
  if (/\bINTO\s+(OUTFILE|DUMPFILE)\b/i.test(stripped)) result.intoFile = true;
  if (/\bINTO\s+@[A-Za-z0-9_]/i.test(stripped)) result.intoUserVariable = true;
  if (/\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(stripped)) result.lockInShareMode = true;
  if (/\bLOAD_FILE\s*\(/i.test(stripped) || /\bLOAD\s+DATA\b/i.test(stripped)) result.loadFile = true;

  return result;
}

// Validates a MySQL read-only statement and returns the driver SQL with `?`
// placeholders plus the ordered parameter map. Never echoes the SQL text.
function prepareMysqlReadOnlyQuery(sql, params = {}) {
  const scanned = scanMysqlSql(sql);
  if (scanned.error) throw sqlRejected(`SQL is not a valid single statement: ${scanned.error}`);
  if (scanned.statements > 1) throw sqlRejected("Multiple statements are not allowed");
  if (scanned.statements === 0) throw sqlRejected("SQL must contain one statement");
  if (scanned.executableComment) throw sqlRejected("Executable version comments are not allowed");
  if (scanned.intoFile) throw sqlRejected("SELECT ... INTO OUTFILE/DUMPFILE is not allowed");
  if (scanned.intoUserVariable) throw sqlRejected("SELECT ... INTO a user variable is not allowed");
  if (scanned.lockInShareMode) throw sqlRejected("Locking reads are not allowed");
  if (scanned.loadFile) throw sqlRejected("File access functions are not allowed");

  const analysis = analyzeSql(sql, { dialect: "mysql", operation: "SELECT" });
  if (!analysis || analysis.isValid !== true) {
    throw sqlRejected("SQL could not be parsed as a MySQL read-only statement");
  }
  if (analysis.isMultiple) throw sqlRejected("Multiple statements are not allowed");
  if (analysis.isReadOnly !== true) throw sqlRejected("Only read-only SELECT statements are allowed");
  if (analysis.hasDataModifyingCte) throw sqlRejected("Data-modifying CTEs are not allowed");
  if (analysis.hasSelectInto) throw sqlRejected("SELECT ... INTO is not allowed");
  if (analysis.hasLockingRead) throw sqlRejected("Locking reads are not allowed");

  const trimmed = String(sql).trim();
  if (!/^(SELECT|WITH)\b/i.test(trimmed)) {
    throw sqlRejected("Only read-only SELECT statements are allowed");
  }

  const { sql: driverSql, paramMap } = rewritePlaceholders(sql, "mysql");
  const values = [];
  for (const placeholder of paramMap) {
    const value = params[placeholder.name];
    if (value === undefined) throw paramInvalid(`Missing value for parameter '${placeholder.name}'`);
    values.push(value);
  }
  return { driverSql, paramMap, values, analysis };
}

// Wraps the validated query so the server transfers at most maxRows + 1 rows,
// keeping the inner ORDER BY / LIMIT semantics intact.
function buildBoundedMysqlQuery(driverSql, values, maxRows) {
  const boundedSql = `SELECT * FROM (\n${driverSql}\n) AS dataapi_bounded LIMIT ?`;
  return { boundedSql, boundedValues: [...values, maxRows + 1] };
}

// Validates a MySQL single-statement write (INSERT/UPDATE/DELETE) and returns
// the normalized driver SQL with `?` placeholders plus ordered parameter values.
function prepareMysqlWriteQuery(sql, params = {}) {
  const scanned = scanMysqlSql(sql);
  if (scanned.error) throw sqlRejected(`SQL is not a valid single statement: ${scanned.error}`);
  if (scanned.statements > 1) throw sqlRejected("Multiple statements are not allowed");
  if (scanned.statements === 0) throw sqlRejected("SQL must contain one statement");
  if (scanned.executableComment) throw sqlRejected("Executable version comments are not allowed");
  if (scanned.intoFile) throw sqlRejected("INTO OUTFILE/DUMPFILE is not allowed");
  if (scanned.intoUserVariable) throw sqlRejected("User variable writes are not allowed");
  if (scanned.loadFile) throw sqlRejected("File access functions are not allowed");

  const validated = validateSingleWriteSql(sql, "mysql");
  const { sql: driverSql, paramMap } = rewritePlaceholders(validated.sql, "mysql");
  const values = bindWriteParams(paramMap, params);
  return { driverSql, paramMap, values, statementType: validated.statementType };
}

module.exports = {
  scanMysqlSql,
  prepareMysqlReadOnlyQuery,
  prepareMysqlWriteQuery,
  buildBoundedMysqlQuery
};
