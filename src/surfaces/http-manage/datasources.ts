"use strict";

import type { ManageRequestContext, MiddlewareHelpers } from "../http-common/types.ts";

const { recordAudit } = require("../../server/support");
const { sendJson, readBody } = require("../http-common/transport.ts");

type DatasourcesManageDeps = {
  store: any;
  datasources: any;
  requireAuthorization: MiddlewareHelpers["requireAuthorization"];
};

function createDatasourcesManageHandler({ store, datasources, requireAuthorization }: DatasourcesManageDeps) {
  return async function handleDatasourcesManage(ctx: ManageRequestContext): Promise<boolean> {
    const { req, res, resource, resourceId, subAction, actor } = ctx;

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
