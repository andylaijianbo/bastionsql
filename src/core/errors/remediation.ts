export interface AgentRemediationDetail {
  code: string;
  retryable: boolean;
  action: string;
  remediationHint: string;
  details: Record<string, unknown>;
}

interface RemediationRule {
  retryable: boolean;
  action: string;
  buildHint: (details: Record<string, unknown>) => string;
}

const REMEDIATION_RULES: Record<string, RemediationRule> = {
  SQLAPI_PARAM_INVALID: {
    retryable: true,
    action: "fix_parameters",
    buildHint: (details) => {
      const issues = Array.isArray(details.details)
        ? details.details.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
      const suffix = issues.length > 0 ? ` Issues: ${issues.join("; ")}` : "";
      return `Inspect the API inputSchema via dataapi_describe_api and retry with valid parameter types, required fields, and constraints.${suffix}`;
    }
  },
  SQLAPI_FIELD_DENIED: {
    retryable: true,
    action: "omit_denied_fields",
    buildHint: (details) => {
      const denied = Array.isArray(details.fields)
        ? details.fields.filter((f): f is string => typeof f === "string" && f.length > 0)
        : typeof details.field === "string" && details.field.length > 0
          ? [details.field]
          : [];
      const list = denied.length > 0 ? ` (${denied.join(", ")})` : "";
      return `Remove denied field(s)${list} from the 'fields' argument, or omit 'fields' to project all permitted fields. Call dataapi_describe_api to inspect permittedFields.`;
    }
  },
  SQLAPI_RATE_LIMITED: {
    retryable: true,
    action: "wait_and_retry",
    buildHint: (details) => {
      const waitSeconds =
        typeof details.retryAfterSeconds === "number" && Number.isFinite(details.retryAfterSeconds)
          ? details.retryAfterSeconds
          : typeof details.retryAfterMs === "number" && Number.isFinite(details.retryAfterMs)
            ? Math.max(1, Math.ceil(details.retryAfterMs / 1000))
            : null;
      const waitClause = waitSeconds !== null ? `Wait ${waitSeconds}s before retrying` : "Wait briefly before retrying";
      return `${waitClause} and reduce call frequency to stay within the access binding rate limit.`;
    }
  },
  SQLAPI_NO_ACTIVE_RELEASE: {
    retryable: false,
    action: "discover_active_apis",
    buildHint: () =>
      "No active release is published for this API in the target environment. Call dataapi_discover_apis to find available active APIs or contact the API owner to activate a release."
  },
  SQLAPI_FORBIDDEN: {
    retryable: false,
    action: "request_access_binding",
    buildHint: () =>
      "Consumer lacks an active, unexpired access binding or required permissions for this API. Ask an administrator to grant or renew an Access Binding, or use dataapi_discover_apis to view bound APIs."
  },
  SQLAPI_UNAUTHENTICATED: {
    retryable: false,
    action: "refresh_credentials",
    buildHint: () =>
      "Consumer credential is missing, invalid, expired, or revoked. Supply a valid consumer credential token and retry."
  },
  SQLAPI_TIMEOUT: {
    retryable: true,
    action: "narrow_query_and_retry",
    buildHint: () =>
      "Execution exceeded the timeout limit. Narrow query parameters, request fewer fields, or reduce result scope before retrying."
  },
  SQLAPI_LOOP_DETECTED: {
    retryable: false,
    action: "stop_and_change_strategy",
    buildHint: () =>
      "Identical repeated tool calls were detected within the loop-breaker window. Stop repeating the same invocation and inspect prior outputs or change parameters."
  },
  SQLAPI_PAYLOAD_TOO_LARGE: {
    retryable: true,
    action: "paginate_or_narrow_fields",
    buildHint: () =>
      "Response exceeded maxResponseBytes. Pass the returned cursor to paginate, request fewer fields, add tighter filters, or increase maxResponseBytes within policy limits."
  },
  SQLAPI_APPROVAL_REQUIRED: {
    retryable: false,
    action: "obtain_human_approval",
    buildHint: () =>
      "Operation exceeds the batch or risk threshold and requires human approval. Obtain an approvalTicketId or run in dry-run mode first."
  },
  SQLAPI_DATASOURCE_UNAVAILABLE: {
    retryable: true,
    action: "retry_with_backoff",
    buildHint: () =>
      "The backing data source is temporarily unavailable. Retry with exponential backoff."
  },
  SQLAPI_CONTRACT_MISMATCH: {
    retryable: false,
    action: "report_contract_drift",
    buildHint: () =>
      "Execution result did not match the declared API output contract. Report this contract drift to the API owner."
  },
  SQLAPI_NOT_FOUND: {
    retryable: false,
    action: "discover_available_apis",
    buildHint: () =>
      "The requested API or resource was not found. Call dataapi_discover_apis or resources/list to inspect available targets."
  },
  SQLAPI_VALIDATION_FAILED: {
    retryable: false,
    action: "fix_request",
    buildHint: () =>
      "Request failed platform validation. Review the error message and input constraints before retrying."
  },
  SQLAPI_SQL_REJECTED: {
    retryable: false,
    action: "report_policy_violation",
    buildHint: () =>
      "The query was rejected by SQL safety policy. Contact the API owner to review the published definition."
  },
  SQLAPI_DEFINITION_INVALID: {
    retryable: false,
    action: "fix_definition",
    buildHint: () =>
      "The API definition is invalid. Contact the API owner to repair and republish the definition."
  },
  SQLAPI_EXECUTION_FAILED: {
    retryable: false,
    action: "inspect_error_and_retry",
    buildHint: () =>
      "Execution failed unexpectedly. Inspect the error message and traceId; retry only if the failure is transient."
  },
  SQLAPI_COMPATIBILITY_MIGRATION_REQUIRED: {
    retryable: false,
    action: "acknowledge_migration_or_version",
    buildHint: () =>
      "Breaking contract changes affect an active consumer. Coordinate caller migration and pass compatibilityAck (or use an authorized emergency revocation override for field removal/denial)."
  },
  SQLAPI_COMPATIBILITY_PARALLEL_VERSION_REQUIRED: {
    retryable: false,
    action: "publish_parallel_version",
    buildHint: () =>
      "Incompatible contract changes affect wire types, routes, or multiple consumers. Publish a parallel new API version/path instead of mutating the active release in-place."
  },
  SQLAPI_ACCEPTANCE_FAILED: {
    retryable: false,
    action: "fix_and_rerun_acceptance",
    buildHint: () =>
      "Built-in HTTP/MCP acceptance verification is missing, stale, or failing. Run and pass all acceptance cases against the current candidate definition before activation."
  },
  SQLAPI_CURSOR_STALE: {
    retryable: false,
    action: "restart_pagination",
    buildHint: () =>
      "The pagination cursor was issued for an earlier API release or ordering configuration. Discard the stale cursor and restart pagination from page 1 without 'cursor'."
  }
};

function normalizeDetails(details: unknown): Record<string, unknown> {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return {};
  }
  return { ...(details as Record<string, unknown>) };
}

function buildAgentRemediation(code: string, details?: Record<string, unknown>): AgentRemediationDetail {
  const normalizedCode = typeof code === "string" && code.trim().length > 0 ? code.trim() : "SQLAPI_EXECUTION_FAILED";
  const safeDetails = normalizeDetails(details);
  const rule = REMEDIATION_RULES[normalizedCode];

  if (!rule) {
    return {
      code: normalizedCode,
      retryable: Boolean(safeDetails.retry),
      action: "inspect_error",
      remediationHint: `Unexpected error '${normalizedCode}'. Inspect the error message and traceId before retrying.`,
      details: safeDetails
    };
  }

  const retryable =
    normalizedCode === "SQLAPI_EXECUTION_FAILED" && typeof safeDetails.retry === "boolean"
      ? safeDetails.retry
      : rule.retryable;

  return {
    code: normalizedCode,
    retryable,
    action: rule.action,
    remediationHint: rule.buildHint(safeDetails),
    details: safeDetails
  };
}

module.exports = { buildAgentRemediation };
