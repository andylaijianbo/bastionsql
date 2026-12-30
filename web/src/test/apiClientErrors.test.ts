import { describe, expect, it } from "vitest";
import { apiFetch, BastionApiError, errorPayload } from "../api/client";
import { stubFetch } from "./helpers";

function errorResponse(status: number, body: string): Response {
  return { ok: false, status, headers: new Headers(), text: async () => body } as Response;
}

async function failure(body: string, status = 400): Promise<BastionApiError> {
  stubFetch(() => errorResponse(status, body));
  const err = await apiFetch("/api/v1/thing").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BastionApiError);
  return err as BastionApiError;
}

describe("apiFetch error decoding", () => {
  it("reads RFC 9457 top-level members without the legacy envelope", async () => {
    const err = await failure(JSON.stringify({
      type: "https://example/docs/errors.md#bastion_not_found", title: "Not Found", status: 404,
      code: "BASTION_NOT_FOUND", detail: "API not found", traceId: "tr-p",
    }), 404);
    expect(err.code).toBe("BASTION_NOT_FOUND");
    expect(err.message).toBe("API not found");
    expect(err.traceId).toBe("tr-p");
  });

  it("ignores the removed legacy envelope even when top-level members exist", async () => {
    const err = await failure(JSON.stringify({
      code: "BASTION_FORBIDDEN", detail: "top-level detail",
      error: { code: "BASTION_FORBIDDEN", message: "legacy message", traceId: "tr-l" },
    }), 403);
    expect(err.message).toBe("top-level detail");
    expect(err.traceId).not.toBe("tr-l");
  });

  it("does not read the removed legacy error envelope", async () => {
    const err = await failure(JSON.stringify({ error: { code: "VALIDATION", message: "Reason is required" } }));
    expect(err.code).toBe("HTTP_ERROR");
    expect(err.message).toBe("HTTP 400");
  });

  it("turns an OAuth string error into a readable message", async () => {
    const err = await failure(JSON.stringify({ error: "invalid_grant", error_description: "code expired" }));
    expect(err.code).toBe("invalid_grant");
    expect(err.message).toBe("code expired");
  });

  it("uses a non-JSON body as the message", async () => {
    const err = await failure("upstream exploded", 502);
    expect(err.code).toBe("HTTP_ERROR");
    expect(err.message).toBe("upstream exploded");
  });
});

describe("errorPayload", () => {
  it("keeps JSON-RPC error objects (MCP sandbox channel) and ignores success bodies", () => {
    expect(errorPayload({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad params" } }))
      .toEqual({ code: -32602, message: "bad params" });
    expect(errorPayload({ data: [], meta: {} })).toBeUndefined();
    expect(errorPayload("text")).toBeUndefined();
  });

  it("reads remediationHint from RFC 9457 top-level members", () => {
    expect(errorPayload({ code: "BASTION_OBO_REQUIRED", detail: "needs user", remediationHint: "send X-Delegated-User-Token" }))
      .toMatchObject({ code: "BASTION_OBO_REQUIRED", message: "needs user", remediationHint: "send X-Delegated-User-Token" });
    expect(errorPayload({ error: { code: "BASTION_FORBIDDEN", message: "legacy" } })).toBeUndefined();
    expect(errorPayload({ error: "invalid_grant", error_description: "expired" }))
      .toEqual({ code: "invalid_grant", message: "expired" });
  });
});
