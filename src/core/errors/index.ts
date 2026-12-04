import type { AgentRemediationDetail } from "./remediation.ts";

export type { AgentRemediationDetail };

const { buildAgentRemediation } = require("./remediation.ts") as {
  buildAgentRemediation: (code: string, details?: Record<string, unknown>) => AgentRemediationDetail;
};

module.exports = { buildAgentRemediation };
