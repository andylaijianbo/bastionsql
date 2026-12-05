"use strict";

import type { ReleaseDefinitionInput } from "../core/contract/types.ts";

interface ApiBundleModule {
  exists: (workspacePath: string, id: string) => boolean;
  listIds: (workspacePath: string) => string[];
  readDefinition: (workspacePath: string, id: string) => ReleaseDefinitionInput;
  writeDefinition: (workspacePath: string, id: string, def: Partial<ReleaseDefinitionInput>) => void;
}

interface HashModule {
  computeDefinitionHash: (definition: Partial<ReleaseDefinitionInput>) => string;
}

export type ManageRequestFn = (opts: {
  server: string;
  token: string;
  method?: string;
  path: string;
  body?: unknown;
}) => Promise<any>;

export interface SyncBaseOptions {
  manageRequest: ManageRequestFn;
  server: string;
  token: string;
  workspace: string;
  apiIds?: string[];
  dryRun?: boolean;
}

export interface PullOptions extends SyncBaseOptions {
  includeCandidates?: boolean;
}

export interface SyncWorkspaceOptions extends PullOptions {
  apply?: boolean;
  prefer?: "server" | "local";
}

const bundle = require("../kernel/bundle") as ApiBundleModule;
const { computeDefinitionHash } = require("../kernel/hash") as HashModule;
const { CODES } = require("../kernel/errors") as { CODES: Record<string, string> };

function filterIds(allIds: string[], apiIds?: string[]): string[] {
  if (!Array.isArray(apiIds) || apiIds.length === 0) return allIds;
  const allow = new Set(apiIds.map((s) => String(s).trim()).filter(Boolean));
  return allIds.filter((id) => allow.has(id));
}

function pickLatestCandidateDef(detail: any): ReleaseDefinitionInput | null {
  const candidates = Array.isArray(detail?.candidates) ? detail.candidates : [];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (candidates[i] && candidates[i].definition) {
      return candidates[i].definition as ReleaseDefinitionInput;
    }
  }
  return null;
}

function normalizeServerDefinition(detail: any, options: { includeCandidates?: boolean } = {}): ReleaseDefinitionInput | null {
  const includeCandidates = Boolean(options.includeCandidates);
  const activeDef = detail?.activeRelease?.definition as ReleaseDefinitionInput | undefined;
  const candDef = pickLatestCandidateDef(detail);

  const selected = includeCandidates ? candDef || activeDef || null : activeDef || candDef || null;
  if (!selected) return null;
  return {
    api: selected.api || {},
    sql: selected.sql ?? "",
    params: Array.isArray(selected.params) ? selected.params : [],
    fields: Array.isArray(selected.fields) ? selected.fields : []
  };
}

async function fetchServerApiDetail(manageRequest: ManageRequestFn, server: string, token: string, id: string): Promise<any | null> {
  try {
    return await manageRequest({
      server,
      token,
      method: "GET",
      path: `/manage/apis/${encodeURIComponent(id)}`
    });
  } catch (err: any) {
    if (err && (err.status === 404 || err.code === CODES.SQLAPI_NOT_FOUND)) {
      return null;
    }
    throw err;
  }
}

async function pullFromServer({
  manageRequest,
  server,
  token,
  workspace,
  apiIds,
  includeCandidates = false,
  dryRun = false
}: PullOptions) {
  const serverApis = (await manageRequest({ server, token, method: "GET", path: "/manage/apis" })) as Array<{ id: string }>;
  const targetIds = filterIds(
    (Array.isArray(serverApis) ? serverApis : []).map((a) => a.id).sort(),
    apiIds
  );

  const pulled: string[] = [];
  const unchanged: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const id of targetIds) {
    const detail = await fetchServerApiDetail(manageRequest, server, token, id);
    const serverDef = normalizeServerDefinition(detail, { includeCandidates });
    if (!serverDef) {
      skipped.push({ id, reason: "no-definition" });
      continue;
    }
    const serverHash = computeDefinitionHash(serverDef);
    if (bundle.exists(workspace, id)) {
      const localHash = computeDefinitionHash(bundle.readDefinition(workspace, id));
      if (localHash === serverHash) {
        unchanged.push(id);
        continue;
      }
    }
    if (!dryRun) {
      bundle.writeDefinition(workspace, id, serverDef);
    }
    pulled.push(id);
  }

  return { pulled, unchanged, skipped, dryRun: Boolean(dryRun) };
}

async function pushToServer({
  manageRequest,
  server,
  token,
  workspace,
  apiIds,
  dryRun = false
}: SyncBaseOptions) {
  const targetIds = filterIds(bundle.listIds(workspace), apiIds);
  const pushed: Array<{ id: string; candidateId?: string; state?: string; dryRun?: boolean }> = [];
  const unchanged: string[] = [];
  const errors: Array<{ id: string; message: string }> = [];

  for (const id of targetIds) {
    try {
      const localDef = bundle.readDefinition(workspace, id);
      const localHash = computeDefinitionHash(localDef);
      const detail = await fetchServerApiDetail(manageRequest, server, token, id);
      const serverDef = detail ? normalizeServerDefinition(detail, { includeCandidates: true }) : null;
      const serverHash = serverDef ? computeDefinitionHash(serverDef) : null;

      if (serverHash && serverHash === localHash) {
        unchanged.push(id);
        continue;
      }

      if (dryRun) {
        pushed.push({ id, dryRun: true });
        continue;
      }

      const res = await manageRequest({
        server,
        token,
        method: "POST",
        path: `/manage/apis/${encodeURIComponent(id)}/candidates`,
        body: {
          definition: {
            api: localDef.api,
            sql: localDef.sql,
            params: localDef.params,
            fields: localDef.fields
          }
        }
      });
      pushed.push({
        id,
        candidateId: res?.candidate?.id || res?.id,
        state: res?.candidate?.state || res?.state
      });
    } catch (err: any) {
      errors.push({ id, message: err?.message ? String(err.message) : String(err) });
    }
  }

  return { pushed, unchanged, errors, dryRun: Boolean(dryRun) };
}

async function syncWorkspace({
  manageRequest,
  server,
  token,
  workspace,
  apiIds,
  includeCandidates = false,
  dryRun = false,
  apply = false,
  prefer
}: SyncWorkspaceOptions) {
  const localIds = new Set(filterIds(bundle.listIds(workspace), apiIds));
  const serverApis = (await manageRequest({ server, token, method: "GET", path: "/manage/apis" })) as Array<{ id: string }>;
  const serverIds = new Set(filterIds((Array.isArray(serverApis) ? serverApis : []).map((a) => a.id), apiIds));
  const allIds = Array.from(new Set([...localIds, ...serverIds])).sort();

  const inSync: string[] = [];
  const serverOnly: string[] = [];
  const localOnly: string[] = [];
  const diverged: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const serverDefs = new Map<string, ReleaseDefinitionInput>();

  for (const id of allIds) {
    const hasLocal = localIds.has(id);
    const hasServer = serverIds.has(id);
    if (hasLocal && !hasServer) {
      localOnly.push(id);
      continue;
    }
    const detail = await fetchServerApiDetail(manageRequest, server, token, id);
    const serverDef = normalizeServerDefinition(detail, { includeCandidates });
    if (!hasLocal && hasServer) {
      if (!serverDef) {
        skipped.push({ id, reason: "no-definition" });
      } else {
        serverOnly.push(id);
        serverDefs.set(id, serverDef);
      }
      continue;
    }
    if (hasLocal && hasServer) {
      if (!serverDef) {
        localOnly.push(id);
        continue;
      }
      serverDefs.set(id, serverDef);
      const localHash = computeDefinitionHash(bundle.readDefinition(workspace, id));
      const serverHash = computeDefinitionHash(serverDef);
      if (localHash === serverHash) inSync.push(id);
      else diverged.push(id);
    }
  }

  if (dryRun || !apply) {
    return {
      mode: "preview" as const,
      inSync,
      serverOnly,
      localOnly,
      diverged,
      skipped,
      pulled: [] as string[],
      pushed: [] as Array<{ id: string; candidateId?: string; state?: string }>,
      conflicts: [...diverged],
      errors: [] as Array<{ id: string; message: string }>
    };
  }

  const pulled: string[] = [];
  const pushed: Array<{ id: string; candidateId?: string; state?: string }> = [];
  const conflicts: string[] = [];
  const errors: Array<{ id: string; message: string }> = [];

  for (const id of serverOnly) {
    const def = serverDefs.get(id);
    if (def) {
      bundle.writeDefinition(workspace, id, def);
      pulled.push(id);
    }
  }

  if (localOnly.length > 0) {
    const pushRes = await pushToServer({ manageRequest, server, token, workspace, apiIds: localOnly, dryRun: false });
    pushed.push(...pushRes.pushed);
    errors.push(...pushRes.errors);
  }

  for (const id of diverged) {
    if (prefer === "server") {
      const def = serverDefs.get(id);
      if (def) {
        bundle.writeDefinition(workspace, id, def);
        pulled.push(id);
      }
    } else if (prefer === "local") {
      const pushRes = await pushToServer({ manageRequest, server, token, workspace, apiIds: [id], dryRun: false });
      pushed.push(...pushRes.pushed);
      errors.push(...pushRes.errors);
    } else {
      conflicts.push(id);
    }
  }

  return {
    mode: "apply" as const,
    inSync,
    serverOnly,
    localOnly,
    diverged,
    skipped,
    pulled,
    pushed,
    conflicts,
    errors
  };
}

module.exports = {
  normalizeServerDefinition,
  pullFromServer,
  pushToServer,
  syncWorkspace
};
