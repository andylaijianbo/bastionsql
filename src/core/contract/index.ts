const { compileCapabilityIR } = require("./compiler.ts") as {
  compileCapabilityIR: (
    apiId: string,
    release: import("./types.ts").ReleaseInput,
    options?: import("./types.ts").CompileCapabilityOptions
  ) => import("./types.ts").CapabilityIR;
};

const { projectEffectiveFields, projectMcpTool } = require("./projections.ts") as {
  projectEffectiveFields: (
    ir: import("./types.ts").CapabilityIR,
    bindingAllowedFields: Iterable<string> | null | undefined
  ) => import("./types.ts").EffectiveFieldsProjection;
  projectMcpTool: (
    ir: import("./types.ts").CapabilityIR,
    bindingAllowedFields: Iterable<string> | null | undefined
  ) => import("./types.ts").McpToolDefinition;
};

module.exports = {
  compileCapabilityIR,
  projectEffectiveFields,
  projectMcpTool
};
