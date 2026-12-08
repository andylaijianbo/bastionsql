import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { APIDefinitionPayload, APIListItem, AccessBindingItem, ConsumerItem } from "../api/client";
import CatalogView from "../views/CatalogView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

const definition: APIDefinitionPayload = {
  api: {
    id: "orders",
    name: "Orders Query",
    kind: "sql-read",
    method: "GET",
    path: "/commerce/orders",
    toolset: "commerce",
    dataSource: "commerce-db",
    limits: { timeoutMs: 3000, maxRows: 50 },
  },
  sql: "SELECT id, order_no FROM orders",
  params: [{ name: "status", type: "STRING", required: false, example: "paid" }],
  fields: [
    { name: "id", type: "INTEGER", permission: "Allowed" },
    { name: "order_no", type: "TEXT", permission: "Allowed" },
  ],
};

const apiItem: APIListItem = {
  id: "orders",
  name: "Orders Query",
  activeReleaseNo: 1,
  environment: "prod",
  definition,
};

const consumer: ConsumerItem = {
  id: "reader",
  name: "Orders Reader",
  kind: "service",
  status: "active",
  createdAt: "2026-01-01T00:00:00Z",
};

const binding: AccessBindingItem = {
  id: "bind-1",
  consumerId: "reader",
  apiId: "orders",
  environment: "prod",
  allowedFields: [],
  rateLimitPerMin: 120,
  approvedBy: "admin",
};

describe("CatalogView", () => {
  it("renders the selected capability and its data-plane endpoint", async () => {
    stubFetch(baseHandler());
    renderWithQueryClient(<CatalogView onNavigate={() => undefined} />);

    expect(
      await screen.findByRole("heading", { name: "API Catalog & Contract Documentation" })
    ).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Orders Query" })).toBeInTheDocument();
    expect(await screen.findByText("http://data.local/svc/commerce/orders?env=prod")).toBeInTheDocument();
    expect(await screen.findByText(/Authorized Consumer Bindings/)).toBeInTheDocument();
    expect(await screen.findByText("reader")).toBeInTheDocument();
  });

  it("switches documentation tabs to the MCP contract", async () => {
    stubFetch(baseHandler());
    const user = userEvent.setup();
    renderWithQueryClient(<CatalogView onNavigate={() => undefined} />);

    await screen.findByRole("heading", { name: "Orders Query" });
    await user.click(screen.getByRole("tab", { name: "MCP Tool Schema" }));

    expect(await screen.findByText(/MCP Tool Name/)).toBeInTheDocument();
    expect((await screen.findAllByText(/bastion_invoke_api/)).length).toBeGreaterThan(0);
  });

  it("submits a self-service access request with the entered fields", async () => {
    const fetchMock = stubFetch(baseHandler({
      onSubmitAccessRequest: (body) => {
        const payload = body as Record<string, unknown>;
        expect(payload.consumerId).toBe("reader");
        expect(payload.apiId).toBe("orders");
        expect(payload.environment).toBe("prod");
        expect(payload.reason).toBe("Quarterly reporting");
        return jsonResponse({ id: "req-1", state: "PENDING" });
      },
    }));
    const user = userEvent.setup();
    renderWithQueryClient(<CatalogView onNavigate={() => undefined} />);

    await screen.findByRole("heading", { name: "Orders Query" });
    await user.click(screen.getByRole("button", { name: "Request Access" }));
    expect(await screen.findByText("Submit Self-Service Consumer Access Request")).toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText("Describe the downstream use case and why these fields are needed..."),
      "Quarterly reporting"
    );
    await user.click(screen.getByRole("button", { name: /Submit Request for Review/ }));

    expect(
      await screen.findByText("Access request submitted to Governance queue for human review.")
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/access-requests" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
  });
});

interface HandlerOverrides {
  onSubmitAccessRequest?: (body: unknown) => Response;
}

function baseHandler(overrides: HandlerOverrides = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/apis") return jsonResponse({ items: [apiItem] });
    if (method === "GET" && url === "/api/v1/consumers") return jsonResponse({ items: [consumer] });
    if (method === "GET" && url === "/api/v1/bindings") return jsonResponse({ items: [binding] });
    if (method === "GET" && url.startsWith("/api/v1/access-requests")) return jsonResponse({ items: [] });
    if (method === "GET" && url.startsWith("/api/v1/invocations")) return jsonResponse({ items: [] });
    if (method === "GET" && url === "/api/v1/system/info") {
      return jsonResponse({ role: "all", mode: "server", dataPlaneUrl: "http://data.local" });
    }
    if (method === "GET" && url.startsWith("/api/v1/catalog/openapi")) {
      return jsonResponse({ openapi: "3.1.0", info: { title: "Orders" }, paths: {} });
    }
    if (method === "POST" && url === "/api/v1/access-requests") {
      return overrides.onSubmitAccessRequest
        ? overrides.onSubmitAccessRequest(JSON.parse(String(init.body)))
        : jsonResponse({ id: "req-1", state: "PENDING" });
    }
    return undefined;
  };
}
