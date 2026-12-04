import type {
  CapabilityIR,
  CapabilityKind,
  CapabilityLimits,
  CapabilityRouteSpec,
  McpToolDefinition,
  ReleaseInput,
  SideEffectLevel
} from "../../core/contract/types.ts";

export interface DiscoveryBindingInput {
  allowedFields?: Iterable<string> | null;
  revokedAt?: string | null;
  expiresAt?: string | null;
  environment?: string;
}

export interface DiscoveryEntry {
  apiId?: string;
  ir?: CapabilityIR;
  release?: ReleaseInput;
  binding?: DiscoveryBindingInput | null;
  allowedFields?: Iterable<string> | null;
  domain?: string | null;
  tags?: string[] | null;
}

export interface DiscoverCapabilitiesOptions {
  query?: string | null;
  domain?: string | null;
  tag?: string | null;
  limit?: number | null;
}

export interface CapabilitySummary {
  apiId: string;
  toolName: string;
  name: string;
  description: string;
  freshness: string | null;
  domain: string | null;
  kind: CapabilityKind;
  sideEffect: SideEffectLevel;
  maxRows: number;
}

export interface CapabilityContract {
  apiId: string;
  toolName: string;
  name: string;
  description: string;
  kind: CapabilityKind;
  sideEffect: SideEffectLevel;
  route: CapabilityRouteSpec;
  freshness: string | null;
  limits: CapabilityLimits;
  inputSchema: McpToolDefinition["inputSchema"];
  outputSchema: McpToolDefinition["outputSchema"];
  permittedFields: string[];
  omittedFields: string[];
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

export interface ReadResourceResult {
  contents: McpResourceContent[];
}
