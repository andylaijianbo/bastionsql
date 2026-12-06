"use strict";

import type { ManageRequestContext, MiddlewareHelpers } from "../http-common/types.ts";

const { ROLES } = require("../../kernel/roles");
const { checkRole, recordAudit } = require("../../server/support");
const { introspectDatasourceSchema } = require("../../control-plane/authoring/schema-introspection.ts");
const { sendJson, readBody } = require("../http-common/transport.ts");

type DatasourcesManageDeps = {
  store: any;
  datasources: any;
  requireAuthorization: MiddlewareHelpers["requireAuthorization"];
};

function sanitizeAuthoringDatasource(ds: Record<string, any>) {
  return {
    id: String(ds.id || ""),
    name: String(ds.name || ds.id || ""),
    dialect: typeof ds.dialect === "string" && ds.dialect ? ds.dialect : "postgresql",
    environment: typeof ds.environment === "string" && ds.environment ? ds.environment : "prod",
    status: typeof ds.status === "string" && ds.status ? ds.status : "unknown"
  };
}

function createDatasourcesManageHandler({ store, datasources, requireAuthorization }: DatasourcesManageDeps) {
  return async function handleDatasourcesManage(ctx: ManageRequestContext): Promise<boolean> {
    const { req, res, query, resource, resourceId, subAction, actor } = ctx;

    // GET /manage/authoring/datasources (non-secret catalog for API authors)
    if (resource === "authoring" && resourceId === "datasources" && !subAction && req.method === "GET") {
      checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "listing authoring datasources");
      const list = await datasources.list();
      sendJson(
        res,
        200,
        (Array.isArray(list) ? list : []).map((ds: Record<string, any>) => sanitizeAuthoringDatasource(ds))
      );
      return true;
    }

    // GET /manage/datasources/:id/schema (read-only schema introspection for API authors)
    if (resource === "datasources" && resourceId && subAction === "schema" && req.method === "GET") {
      checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "inspecting datasource schema");
      const result = await introspectDatasourceSchema({
        datasources,
        dataSourceId: resourceId,
        schema: typeof query.schema === "string" ? query.schema : null,
        table: typeof query.table === "string" ? query.table : null
      });
      sendJson(res, 200, result);
      return true;
    }

    // S5: Data Sources Management (/manage/datasources)
    if (resource === "datasources") {
      requireAuthorization(actor, "datasources.manage");
      if (!resourceId && req.method === "GET") {
        const list = await datasources.list();
        sendJson(res, 200, list);
        return true;
      }
      if (!resourceId && req.method === "POST") {
        const body = await readBody(req);
        const { id, name, dialect, connection, environment } = body;
        const created = await datasources.register({ id, name, dialect, connection, environment, actor });
        sendJson(res, 201, created);
        return true;
      }
      if (resourceId && !subAction && req.method === "PATCH") {
        const patch = await readBody(req);
        const updated = await datasources.update(resourceId, patch, actor);
        sendJson(res, 200, updated);
        return true;
      }
      if (resourceId && !subAction && req.method === "DELETE") {
        await datasources.delete(resourceId, actor);
        sendJson(res, 200, { deleted: true, id: resourceId });
        return true;
      }
      if (resourceId && subAction === "test" && req.method === "POST") {
        const testRes = await datasources.testConnection(resourceId);
        await recordAudit(store, actor, "datasource.test", "datasource", resourceId, `Tested data source ${resourceId}`, {
          ok: testRes.ok,
          error: testRes.error
        });
        sendJson(res, 200, testRes);
        return true;
      }
    }

    return false;
  };
}

module.exports = { createDatasourcesManageHandler };
