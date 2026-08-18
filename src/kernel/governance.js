const { CODES } = require("./errors");

const PACKAGES = [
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

const POLICIES = [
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

const ERROR_CATALOG = [
  { code: CODES.SQLAPI_VALIDATION_FAILED, when: "Definition fails validate rules" },
  { code: CODES.SQLAPI_LOCK_HELD, when: "Another actor holds an unexpired Edit Lock" },
  { code: CODES.SQLAPI_LOCK_REQUIRED, when: "Mutating call without a lock held by the caller" },
  { code: CODES.SQLAPI_LOCK_STALE, when: "Caller does not hold a valid lock and on-disk hash ≠ head.json" },
  { code: CODES.SQLAPI_FIELD_DENIED, when: "debug was called with a Denied name in fields" },
  { code: CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, when: "High-risk publish without approval" },
  { code: CODES.SQLAPI_NOT_FOUND, when: "Unknown API id" },
  { code: CODES.SQLAPI_STATE_CORRUPT, when: ".state/ cannot be parsed, or head.json is missing" },
  { code: CODES.SQLAPI_NO_SNAPSHOT, when: "rollback with no matching versions/vN" }
];

function listPackages() {
  return PACKAGES.map((row) => ({ ...row }));
}

function listPolicies() {
  return POLICIES.map((row) => ({ ...row }));
}

function listErrorCodes() {
  return ERROR_CATALOG.map((row) => ({ ...row }));
}

module.exports = { listPackages, listPolicies, listErrorCodes };
