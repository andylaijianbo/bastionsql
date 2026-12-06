"use strict";

import type { IncomingMessage, ServerResponse } from "node:http";
import type * as http from "node:http";
import type * as https from "node:https";
import type {
  AuthorizationActor,
  AuthorizationDecision,
  AuthorizationResource
} from "../../server/authorization/index.ts";

export type ServerRole = "all" | "control" | "data";

export type HeaderMap = Record<string, string | number>;

export type SendResponseOptions = {
  allowCors?: boolean;
  headers?: HeaderMap;
};

export type ResponseSender = (
  status: number,
  payload: unknown,
  options?: SendResponseOptions
) => void;

export type RequestContext = {
  req: IncomingMessage;
  res: ServerResponse;
  reqUrl: URL;
  pathname: string;
  query: Record<string, string>;
  requestTraceId: string | null;
  sendResponse: ResponseSender;
};

export type ManageRequestContext = RequestContext & {
  parts: string[];
  resource: string | undefined;
  resourceId: string | undefined;
  subAction: string | undefined;
  actor: AuthorizationActor & {
    id: string;
    roles: string[];
    team?: string | null;
    kind?: string;
    sessionId?: string;
    idleExpiresAt?: string | null;
    absoluteExpiresAt?: string | null;
  };
  sessionToken: string | null;
};

export type InvocationSummaryLimits = {
  defaultDays: number;
  maxDays: number;
  maxRows: number;
  maxGroups: number;
};

export type TransportSecurityHelpers = {
  SESSION_COOKIE_TRANSPORT_MESSAGE: string;
  normalizePeerAddress: (address: unknown) => string | null;
  peerIsLoopback: (req: IncomingMessage) => boolean;
  peerIsTrustedProxy: (req: IncomingMessage) => boolean;
  forwardingHeadersPresent: (req: IncomingMessage) => boolean;
  hostHeaderName: (req: IncomingMessage) => string;
  isLoopbackRequest: (req: IncomingMessage) => boolean;
  forwardedProto: (req: IncomingMessage) => string | null;
  cookieSessionTransportAllowed: (req: IncomingMessage) => boolean;
  trustedClientIp: (req: IncomingMessage) => string;
};

export type MiddlewareHelpers = {
  summaryLimits: InvocationSummaryLimits;
  requireAuthorization: (
    actor: AuthorizationActor | null | undefined,
    action: string,
    resource?: AuthorizationResource
  ) => AuthorizationDecision;
  registerAuthFailure: (req: IncomingMessage, phase: string) => Promise<void>;
  visibleInvocations: (actor: AuthorizationActor, filter: Record<string, unknown>) => Promise<any[]>;
  authorizeMetrics: (req: IncomingMessage) => Promise<{ allowed: boolean; status?: number; via?: string }>;
  authenticateManageActor: (
    req: IncomingMessage,
    res: ServerResponse
  ) => Promise<{
    handled: boolean;
    actor: ManageRequestContext["actor"] | null;
    sessionToken: string | null;
  }>;
};

export type McpTransportController = {
  handleMcpRequest: (ctx: RequestContext) => Promise<boolean>;
  notifyMcpToolsChanged: (consumerId?: string | null) => void;
  broadcastToolsChanged: (consumerId?: string | null) => void;
  broadcastToolsChangedByApi: (apiId: string, environment?: string | null) => Promise<void>;
  closeMcpStreams: () => void;
  mcpTransportStats: () => { sessions: number; streams: number; subscriptions: number };
};

export type StudioAppDependencies = {
  store: any;
  identity: any;
  publication: any;
  acceptance?: any;
  execution: any;
  mcp: any;
  authoringMcp?: any;
  datasources: any;
  config?: any;
  configSource?: string;
  options?: Record<string, any>;
  tls?: https.ServerOptions | null;
  role?: ServerRole;
  retentionStatus?: (() => unknown) | null;
  secretConfigured?: { secretKey?: boolean; paramHashKey?: boolean } | null;
  isDevInsecure?: boolean | null;
  paramHashKey?: string | null;
  sharedAuthFailureLimiter?: any;
  clusterStatus?: (() => unknown) | null;
  policyStatus?: (() => unknown) | null;
  policyDetail?: (() => unknown[]) | null;
  jobsStatus?: (() => Promise<unknown>) | null;
  logger?: any;
  jobHistory?: ((name: string, limit: number) => Promise<unknown>) | null;
  jobsRun?: ((name: string, meta?: Record<string, unknown>) => Promise<unknown>) | null;
  datasourceHealth?: (() => Promise<unknown>) | null;
  servingMetrics?: any;
  tracing?: any;
  openApiValidator?: any;
  metricsToken?: string | null;
  publishMetricsGauges?: (() => void) | null;
  auth?: any;
  keysRotate?: ((actor: unknown) => Promise<any>) | null;
  publishChange?: ((payload: { type: string; consumerId: string | null }) => void) | null;
  invocationSummaryLimits?: Partial<InvocationSummaryLimits> | null;
};

export type StudioHttpServer = (http.Server | https.Server) & {
  tlsEnabled: boolean;
  inflightRequests: () => number;
  notifyMcpToolsChanged: (consumerId?: string | null) => void;
  closeMcpStreams: () => void;
  mcpTransportStats: () => { sessions: number; streams: number; subscriptions: number };
};
