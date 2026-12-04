"use strict";

const { CATALOG_CODES } = require("./errors");
const { fail } = require("./guards");

// API ids use lowercase letters, digits, and dashes. The tool name is the same
// id with dashes mapped to underscores, which is reversible because an API id
// never contains an underscore.
const API_ID_REGEX = /^[a-z0-9][a-z0-9-]{2,63}$/;
const TOOL_NAME_REGEX = /^[a-z0-9][a-z0-9_]{2,63}$/;

function toolNameForApi(apiId) {
  if (typeof apiId !== "string" || !API_ID_REGEX.test(apiId)) {
    fail(CATALOG_CODES.CATALOG_INVALID_INPUT, "apiId must be a lowercase dashed identifier");
  }
  return apiId.replace(/-/g, "_");
}

function apiIdForToolName(toolName) {
  if (typeof toolName !== "string" || !TOOL_NAME_REGEX.test(toolName)) {
    fail(CATALOG_CODES.CATALOG_INVALID_INPUT, "tool name must be a lowercase underscore identifier");
  }
  return toolName.replace(/_/g, "-");
}

module.exports = { toolNameForApi, apiIdForToolName, API_ID_REGEX, TOOL_NAME_REGEX };
