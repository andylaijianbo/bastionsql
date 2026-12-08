import { describe, expect, it } from "vitest";
import { apiFetch, BastionApiError } from "../api/client";
import { stubFetch } from "./helpers";

describe("apiFetch trace propagation", () => {
  it("sends a W3C traceparent header with the request", async () => {
    const mock = stubFetch((url) => {
      expect(url).toBe("/api/v1/ping");
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ ok: true }),
      } as Response;
    });

    await apiFetch("/api/v1/ping");

    const init = mock.mock.calls[0]?.[1] as RequestInit;
    const traceparent = new Headers(init.headers).get("traceparent");
    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  });

  it("fills the trace id from the response header when the payload omits it", async () => {
    stubFetch(() => {
      return {
        ok: false,
        status: 500,
        headers: new Headers({ traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` }),
        text: async () => JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }),
      } as Response;
    });

    const err = await apiFetch("/api/v1/boom").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BastionApiError);
    expect((err as BastionApiError).traceId).toBe("a".repeat(32));
  });
});
