const { CODES } = require("./errors") as { CODES: Record<string, string> };

export interface PackageEntry {
  name: string;
  version: string;
  registry: string;
  lock: string;
  scan: string;
}

export interface PolicyEntry {
  operation: string;
  defaultAction: string;
  warning: string;
  approval: string;
}

export interface ErrorCatalogEntry {
  code: string;
  when: string;
}

const PACKAGES: PackageEntry[] = [
  {
    name: "pandas",
    version: "2.2.2",
    registry: "Nexus Repository",
    lock: "locked",
    scan: "pip-audit + OSV-Scanner passed"
  },
  {
    name: "numpy",
    version: "1.26.4",
    registry: "Nexus Repository",
    lock: "locked",
    scan: "pip-audit + OSV-Scanner passed"
  },
  {
    name: "pyarrow",
    version: "15.0.2",
    registry: "Nexus Repository",
    lock: "locked",
    scan: "Trivy image scan passed"
  }
];

const POLICIES: PolicyEntry[] = [
  {
    operation: "SELECT",
    defaultAction: "无需审批",
    warning: "敏感字段、缺少分页",
    approval: "按规则指定复核人"
  },
  {
    operation: "INSERT",
    defaultAction: "无需审批",
    warning: "缺少审计键",
    approval: "高风险数据源需要审批"
  },
  {
    operation: "UPDATE",
    defaultAction: "单行主键写入无需审批",
    warning: "批量 1,000 行以内提醒",
    approval: "超过 1,000 行必须审批"
  },
  {
    operation: "DELETE",
    defaultAction: "单行主键删除无需审批",
    warning: "批量 1,000 行以内提醒",
    approval: "超过 1,000 行必须审批"
  }
];

const ERROR_CATALOG: ErrorCatalogEntry[] = [
  { code: CODES.SQLAPI_VALIDATION_FAILED, when: "Definition fails validate rules" },
  { code: CODES.SQLAPI_LOCK_HELD, when: "Another actor holds an unexpired Edit Lock" },
  { code: CODES.SQLAPI_LOCK_REQUIRED, when: "Mutating call without a lock held by the caller" },
  { code: CODES.SQLAPI_LOCK_STALE, when: "Caller does not hold a valid lock and on-disk hash ≠ head.json" },
  { code: CODES.SQLAPI_FIELD_DENIED, when: "debug was called with a Denied name in fields" },
  { code: CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, when: "High-risk publish without approval" },
  { code: CODES.SQLAPI_NOT_FOUND, when: "Unknown API id" },
  { code: CODES.SQLAPI_STATE_CORRUPT, when: ".state/ cannot be parsed, or head.json is missing" },
  { code: CODES.SQLAPI_NO_SNAPSHOT, when: "rollback with no matching versions/vN" },
  { code: CODES.SQLAPI_APPROVAL_STALE, when: "Approved definition hash no longer matches current content" },
  { code: CODES.SQLAPI_SELF_APPROVAL, when: "Candidate proposer cannot approve their own candidate" },
  { code: CODES.SQLAPI_RELEASE_BASE_STALE, when: "Candidate base release does not match current active release" },
  { code: CODES.SQLAPI_UNAUTHENTICATED, when: "Missing or invalid authentication credential" },
  { code: CODES.SQLAPI_FORBIDDEN, when: "Caller lacks required role or permission" },
  { code: CODES.SQLAPI_PARAM_INVALID, when: "Input parameter violates schema constraint or validation rule" },
  { code: CODES.SQLAPI_SQL_REJECTED, when: "SQL violates safety policy, parser rules, or dialect constraints" },
  { code: CODES.SQLAPI_NO_ACTIVE_RELEASE, when: "No active release published for the requested API" },
  { code: CODES.SQLAPI_RATE_LIMITED, when: "Request rate exceeds configured quota" },
  { code: CODES.SQLAPI_TIMEOUT, when: "Query execution exceeded configured timeout" },
  { code: CODES.SQLAPI_DATASOURCE_UNAVAILABLE, when: "Cannot connect to the requested data source" },
  { code: CODES.SQLAPI_EXECUTION_FAILED, when: "Query execution encountered an unexpected database failure" },
  { code: CODES.SQLAPI_CONTRACT_MISMATCH, when: "Query result columns do not match declared fields contract" },
  { code: CODES.SQLAPI_DEFINITION_INVALID, when: "Definition is missing required consumption fields" },
  { code: CODES.SQLAPI_ROUTE_CONFLICT, when: "Activation conflicts with existing active route path and method" },
  { code: CODES.SQLAPI_LOOP_DETECTED, when: "Identical repeated calls exceeded loop-breaker threshold within window" },
  { code: CODES.SQLAPI_PAYLOAD_TOO_LARGE, when: "Response payload exceeds configured maxResponseBytes budget" },
  { code: CODES.SQLAPI_APPROVAL_REQUIRED, when: "Write operation exceeds batch or risk threshold and requires human approval" },
  { code: CODES.SQLAPI_COMPATIBILITY_MIGRATION_REQUIRED, when: "Breaking contract change impacts an active consumer and requires migration acknowledgement" },
  { code: CODES.SQLAPI_COMPATIBILITY_PARALLEL_VERSION_REQUIRED, when: "Incompatible contract change requires publishing a parallel API version" },
  { code: CODES.SQLAPI_ACCEPTANCE_FAILED, when: "Built-in HTTP/MCP acceptance verification is missing, stale, or failing" },
  { code: CODES.SQLAPI_CURSOR_STALE, when: "Keyset pagination cursor belongs to an older release or changed query definition" }
];

function listPackages(): PackageEntry[] {
  return PACKAGES.map((row) => ({ ...row }));
}

function listPolicies(): PolicyEntry[] {
  return POLICIES.map((row) => ({ ...row }));
}

function listErrorCodes(): ErrorCatalogEntry[] {
  return ERROR_CATALOG.map((row) => ({ ...row }));
}

module.exports = { listPackages, listPolicies, listErrorCodes };
