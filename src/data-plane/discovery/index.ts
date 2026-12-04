import type {
  CapabilityIR,
  EffectiveFieldsProjection,
  McpToolDefinition,
  ReleaseDefinitionInput,
  ReleaseInput,
  ReleaseRecordInput
} from "../../core/contract/types.ts";
import type {
  CapabilityContract,
  CapabilitySummary,
  DiscoverCapabilitiesOptions,
  DiscoveryBindingInput,
  DiscoveryEntry,
  McpResourceDescriptor,
  ReadResourceResult
} from "./types.ts";

export type {
  CapabilityContract,
  CapabilitySummary,
  DiscoverCapabilitiesOptions,
  DiscoveryBindingInput,
  DiscoveryEntry,
  McpResourceDescriptor,
  ReadResourceResult
};

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { compileCapabilityIR, projectEffectiveFields, projectMcpTool } = require("../../core/contract") as {
  compileCapabilityIR: (apiId: string, release: ReleaseInput) => CapabilityIR;
  projectEffectiveFields: (
    ir: CapabilityIR,
    bindingAllowedFields: Iterable<string> | null | undefined
  ) => EffectiveFieldsProjection;
  projectMcpTool: (
    ir: CapabilityIR,
    bindingAllowedFields: Iterable<string> | null | undefined
  ) => McpToolDefinition;
};
const { bindingIsExpired } = require("../../server/support") as {
  bindingIsExpired: (binding: DiscoveryBindingInput | null | undefined, nowMs?: number) => boolean;
};

interface ResolvedEntry {
  ir: CapabilityIR;
  allowedFields: string[];
  domain: string | null;
  tags: string[];
}

const CATALOG_SUMMARY_URI = "dataapi://catalog/summary";
const API_CONTRACT_URI_PREFIX = "dataapi://apis/";
const API_CONTRACT_URI_SUFFIX = "/contract";
const DEFAULT_DISCOVER_LIMIT = 50;

function extractReleaseApiMeta(release: ReleaseInput | undefined): Record<string, unknown> {
  if (!release || typeof release !== "object") return {};
  if ("definition" in release && release.definition && typeof release.definition === "object") {
    const def = release.definition as ReleaseDefinitionInput;
    return (def.api && typeof def.api === "object" ? def.api : {}) as Record<string, unknown>;
  }
  const def = release as ReleaseDefinitionInput;
  return (def.api && typeof def.api === "object" ? def.api : {}) as Record<string, unknown>;
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveEntry(entry: DiscoveryEntry | null | undefined): ResolvedEntry | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.binding) {
    if (entry.binding.revokedAt) return null;
    if (bindingIsExpired(entry.binding)) return null;
  }

  let ir: CapabilityIR | null = entry.ir || null;
  if (!ir && entry.release) {
    const releaseRecord = entry.release as ReleaseRecordInput;
    const apiId = entry.apiId || releaseRecord.apiId || "";
    if (!apiId) return null;
    ir = compileCapabilityIR(apiId, entry.release);
  }
  if (!ir) return null;

  const rawAllowed = entry.allowedFields ?? entry.binding?.allowedFields ?? [];
  const allowedFields = Array.from(rawAllowed || []);
  const releaseApi = extractReleaseApiMeta(entry.release);
  const domain = normalizeDomain(entry.domain ?? releaseApi.domain ?? releaseApi.group);
  const tags = normalizeTags(entry.tags ?? releaseApi.tags);

  return { ir, allowedFields, domain, tags };
}

function resolveEntries(entries: Iterable<DiscoveryEntry> | null | undefined): ResolvedEntry[] {
  if (!entries) return [];
  const resolved: ResolvedEntry[] = [];
  for (const item of entries) {
    const entry = resolveEntry(item);
    if (entry) resolved.push(entry);
  }
  return resolved;
}

function matchesToolset(domain: string | null | undefined, toolset: string | string[] | null | undefined): boolean {
  if (toolset === undefined || toolset === null) return true;
  const requested = Array.isArray(toolset) ? toolset : [toolset];
  const normalizedTargets = requested
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim().toLowerCase());
  if (normalizedTargets.length === 0) return true;
  const normalizedDomain = typeof domain === "string" ? domain.trim().toLowerCase() : "";
  return normalizedDomain.length > 0 && normalizedTargets.includes(normalizedDomain);
}

function scoreText(text: string | null | undefined, fullQuery: string, tokens: string[], weights: { exact: number; contains: number; token: number }): number {
  if (!text) return 0;
  const lower = text.toLowerCase();
  if (lower === fullQuery) return weights.exact;
  let score = 0;
  if (lower.includes(fullQuery)) {
    score += weights.contains;
  }
  for (const token of tokens) {
    if (lower.includes(token)) {
      score += weights.token;
    }
  }
  return score;
}

function scoreEntry(resolved: ResolvedEntry, fullQuery: string, tokens: string[]): number {
  const { ir, allowedFields, domain, tags } = resolved;
  const { permitted } = projectEffectiveFields(ir, allowedFields);

  let score = 0;
  score += scoreText(ir.apiId, fullQuery, tokens, { exact: 120, contains: 60, token: 24 });
  score += scoreText(ir.toolName, fullQuery, tokens, { exact: 110, contains: 55, token: 20 });
  score += scoreText(ir.name, fullQuery, tokens, { exact: 100, contains: 50, token: 20 });
  score += scoreText(domain, fullQuery, tokens, { exact: 50, contains: 35, token: 16 });
  score += scoreText(ir.description, fullQuery, tokens, { exact: 45, contains: 30, token: 12 });

  for (const tag of tags) {
    score += scoreText(tag, fullQuery, tokens, { exact: 55, contains: 30, token: 15 });
  }
  for (const param of ir.params) {
    score += scoreText(param.name, fullQuery, tokens, { exact: 30, contains: 16, token: 8 });
    if (param.description && param.description !== param.name) {
      score += scoreText(param.description, fullQuery, tokens, { exact: 20, contains: 12, token: 5 });
    }
  }
  // Only search permitted fields so release-denied or unbound fields never leak via discovery.
  for (const field of permitted) {
    score += scoreText(field.name, fullQuery, tokens, { exact: 30, contains: 16, token: 8 });
    score += scoreText(field.description, fullQuery, tokens, { exact: 20, contains: 12, token: 5 });
  }

  return score;
}

function toSummary(resolved: ResolvedEntry): CapabilitySummary {
  const { ir, domain } = resolved;
  return {
    apiId: ir.apiId,
    toolName: ir.toolName,
    name: ir.name,
    description: ir.description,
    freshness: ir.freshness,
    domain,
    kind: ir.kind,
    sideEffect: ir.sideEffect,
    maxRows: ir.limits.maxRows
  };
}

function discoverCapabilities(
  entries: Iterable<DiscoveryEntry>,
  options: DiscoverCapabilitiesOptions = {}
): CapabilitySummary[] {
  const resolved = resolveEntries(entries);
  const domainFilter = typeof options.domain === "string" ? options.domain.trim().toLowerCase() : "";
  const tagFilter = typeof options.tag === "string" ? options.tag.trim().toLowerCase() : "";
  const queryText = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
  const tokens = queryText ? queryText.split(/\s+/).filter(Boolean) : [];

  const filtered = resolved.filter((item) => {
    if (domainFilter && (item.domain || "").toLowerCase() !== domainFilter) {
      return false;
    }
    if (tagFilter && !item.tags.some((t) => t.toLowerCase() === tagFilter)) {
      return false;
    }
    return true;
  });

  const scored: Array<{ item: ResolvedEntry; score: number }> = [];
  for (const item of filtered) {
    if (queryText) {
      const score = scoreEntry(item, queryText, tokens);
      if (score > 0) {
        scored.push({ item, score });
      }
    } else {
      scored.push({ item, score: 0 });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.item.ir.apiId.localeCompare(b.item.ir.apiId);
  });

  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_DISCOVER_LIMIT;

  return scored.slice(0, limit).map((entry) => toSummary(entry.item));
}

function describeCapability(
  ir: CapabilityIR,
  bindingAllowedFields: Iterable<string> | null | undefined
): CapabilityContract {
  const projected = projectMcpTool(ir, bindingAllowedFields);
  const effective = projectEffectiveFields(ir, bindingAllowedFields);

  return {
    apiId: ir.apiId,
    toolName: ir.toolName,
    name: ir.name,
    description: ir.description,
    kind: ir.kind,
    sideEffect: ir.sideEffect,
    route: ir.route,
    freshness: ir.freshness,
    limits: ir.limits,
    inputSchema: projected.inputSchema,
    outputSchema: projected.outputSchema,
    permittedFields: effective.permittedNames,
    omittedFields: effective.omittedNames
  };
}

function listCatalogResources(entries: Iterable<DiscoveryEntry>): McpResourceDescriptor[] {
  const resolved = resolveEntries(entries).sort((a, b) => a.ir.apiId.localeCompare(b.ir.apiId));
  const resources: McpResourceDescriptor[] = [
    {
      uri: CATALOG_SUMMARY_URI,
      name: "DataAPI Catalog Summary",
      description: "Compact summary of all permitted data APIs bound to this consumer.",
      mimeType: "application/json"
    }
  ];

  for (const item of resolved) {
    resources.push({
      uri: `${API_CONTRACT_URI_PREFIX}${item.ir.apiId}${API_CONTRACT_URI_SUFFIX}`,
      name: `${item.ir.name} Contract`,
      description: `Full schema contract and permitted fields for ${item.ir.apiId}.`,
      mimeType: "application/json"
    });
  }

  return resources;
}

function parseContractUri(uri: string): string | null {
  if (!uri.startsWith(API_CONTRACT_URI_PREFIX) || !uri.endsWith(API_CONTRACT_URI_SUFFIX)) {
    return null;
  }
  const encodedId = uri.slice(API_CONTRACT_URI_PREFIX.length, uri.length - API_CONTRACT_URI_SUFFIX.length);
  if (!encodedId || encodedId.includes("/")) return null;
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return encodedId;
  }
}

function readCatalogResource(uri: string, entries: Iterable<DiscoveryEntry>): ReadResourceResult {
  const normalizedUri = typeof uri === "string" ? uri.trim() : "";
  const resolved = resolveEntries(entries).sort((a, b) => a.ir.apiId.localeCompare(b.ir.apiId));

  if (normalizedUri === CATALOG_SUMMARY_URI) {
    const apis = resolved.map((item) => toSummary(item));
    return {
      contents: [
        {
          uri: CATALOG_SUMMARY_URI,
          mimeType: "application/json",
          text: JSON.stringify({ apis, total: apis.length }, null, 2)
        }
      ]
    };
  }

  const targetApiId = parseContractUri(normalizedUri);
  if (targetApiId) {
    const matched = resolved.find((item) => item.ir.apiId === targetApiId);
    if (!matched) {
      throw new KernelError(
        CODES.SQLAPI_NOT_FOUND,
        `Resource '${normalizedUri}' was not found or is not permitted for this consumer`,
        { uri: normalizedUri, apiId: targetApiId }
      );
    }
    const contract = describeCapability(matched.ir, matched.allowedFields);
    return {
      contents: [
        {
          uri: normalizedUri,
          mimeType: "application/json",
          text: JSON.stringify(contract, null, 2)
        }
      ]
    };
  }

  throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Unknown resource URI '${normalizedUri}'`, {
    uri: normalizedUri
  });
}

module.exports = {
  CATALOG_SUMMARY_URI,
  discoverCapabilities,
  describeCapability,
  listCatalogResources,
  readCatalogResource,
  matchesToolset
};
