import { describe, expect, it } from "vitest";
import type { PublishedAPIItem } from "../api/client";
import { invokeSnippets } from "../components/catalog/snippets";

const restock: PublishedAPIItem = {
  id: "inventory-restock",
  name: "Inventory Restock",
  activeReleaseNo: 2,
  environment: "test",
  contract: {
    api: { id: "inventory-restock", name: "Inventory Restock", kind: "sql-write", method: "POST", path: "/inventory/restock" },
    sideEffect: "write", explicitFields: true,
    fields: [{ name: "sku", type: "TEXT", permission: "Allowed" }],
  },
};

describe("invokeSnippets", () => {
  const params = { sku: "it's \"A\"", qty: 3, urgent: true, note: null, backorder: false };
  const snippets = invokeSnippets("inventory-restock", restock, "http://data.local", params);

  it("passes the Python body as a JSON string so true/false/null stay valid Python", () => {
    const body = JSON.stringify({ sku: "it's \"A\"", qty: 3, urgent: true, backorder: false });
    expect(snippets.python).toContain(`data=${JSON.stringify(body)}.encode("utf-8")`);
    expect(snippets.python).not.toContain("json.dumps({");
    expect(snippets.python).toContain(`"Authorization": "Bearer " + os.environ["BASTION_CONSUMER_TOKEN"]`);
    expect(snippets.python).not.toContain("${os.environ");
  });

  it("reads RFC 9457 top-level error members with the legacy envelope as fallback", () => {
    expect(snippets.ts).toContain("problem.code ? problem : problem.error ?? {}");
    expect(snippets.ts).toContain("problem.detail ?? error.message");
    expect(snippets.ts).not.toContain("const { error } = await res.json()");
    expect(snippets.python).toContain('body if body.get("code") else body.get("error") or {}');
    expect(snippets.python).toContain('body.get("detail") or error.get("message")');
  });
});
