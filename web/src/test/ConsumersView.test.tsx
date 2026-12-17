import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { AccessBindingItem, PublishedAPIItem, ConsumerItem, ReleaseEnvironment } from "../api/client";
import { PermissionProvider } from "../components/permissions";
import ConsumersView from "../views/ConsumersView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

const consumer: ConsumerItem = {
  id: "reader",
  name: "Orders Reader",
  kind: "agent",
  team: "commerce",
  allowedCidrs: ["10.0.0.0/8"],
  status: "active",
  credentials: [
    {
      id: "cred-1",
      name: "workbench-key",
      prefix: "bsql_c_ab",
      createdAt: "2026-01-01T00:00:00Z",
    },
  ],
  createdAt: "2026-01-01T00:00:00Z",
};

const apiItem: PublishedAPIItem = {
  id: "orders",
  name: "Orders Query",
  activeReleaseNo: 1,
  environment: "prod",
  contract: {
    params: [{ name: "status", type: "STRING", required: false, example: "paid" }],
    fields: [{ name: "id", type: "INTEGER", permission: "Allowed" }, { name: "order_no", type: "TEXT", permission: "Allowed" }],
    explicitFields: true,
    sideEffect: "read",
    api: {
      id: "orders",
      name: "Orders Query",
      kind: "sql-read",
      method: "GET",
      path: "/commerce/orders",
      toolset: "commerce",
    },
  },
};

const binding: AccessBindingItem = {
  id: "bind-1",
  consumerId: "reader",
  apiId: "orders",
  environment: "prod",
  allowedFields: ["id", "order_no"],
  rateLimitPerMin: 120,
  approvedBy: "admin",
};

interface HandlerOverrides {
  onCreateConsumer?: (body: unknown) => Response;
  onMcpCall?: (body: unknown) => Response;
}

function renderConsumers(env: ReleaseEnvironment = "prod", permissions = ["api:read", "consumer:manage"]) {
  return renderWithQueryClient(
    <PermissionProvider permissions={permissions}>
      <ConsumersView env={env} onEnvChange={() => undefined} />
    </PermissionProvider>
  );
}

function baseHandler(overrides: HandlerOverrides = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/consumers") return jsonResponse({ items: [consumer] });
    if (method === "GET" && url === "/api/v1/bindings") return jsonResponse({ items: [binding] });
    if (method === "GET" && url === "/api/v1/apis?published=true&view=catalog&env=prod") return jsonResponse({ items: [apiItem] });
    if (method === "GET" && url === "/api/v1/apis?published=true&view=catalog&env=test") return jsonResponse({ items: [{ ...apiItem, environment: "test" }] });
    if (method === "GET" && url.startsWith("/api/v1/catalog/field-scope?")) {
      const selected = new URL(url, "http://localhost").searchParams.getAll("field");
      return jsonResponse({ fields: apiItem.contract.fields.filter((f) => selected.includes(f.name)), releaseNo: 1, explicitFields: true });
    }
    if (method === "POST" && url === "/api/v1/bindings") return jsonResponse(JSON.parse(String(init.body)));
    if (method === "GET" && url === "/api/v1/system/info") {
      return jsonResponse({ role: "all", mode: "server", dataPlaneUrl: "http://data.local" });
    }
    if (method === "POST" && url === "/api/v1/consumers") {
      return overrides.onCreateConsumer
        ? overrides.onCreateConsumer(JSON.parse(String(init.body)))
        : jsonResponse(consumer);
    }
    if (method === "POST" && url === "/api/v1/consumers/reader/credentials") {
      return jsonResponse({ credentialId: "cred-2", token: "bsql_c_secret_value", prefix: "bsql_c_se" });
    }
    if (method === "POST" && url === "http://data.local/mcp?env=test") {
      return overrides.onMcpCall
        ? overrides.onMcpCall(JSON.parse(String(init.body)))
        : jsonResponse({ jsonrpc: "2.0", result: { ok: true } });
    }
    return undefined;
  };
}

describe("ConsumersView", () => {
  it("lets a reviewer inspect bindings and use the sandbox with read-only management controls", async () => {
    stubFetch(baseHandler());
    const user = userEvent.setup();
    renderConsumers("prod", ["api:read", "api:approve"]);
    await screen.findByText("Orders Reader");
    expect(await screen.findByText("id, order_no · 120/min")).toBeInTheDocument();
    for (const name of ["Create Consumer", "Issue Key", "Save", "Revoke Binding"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    await user.click(screen.getByRole("button", { name: "Try API" }));
    expect(screen.getByRole("button", { name: "Execute MCP tools/call" })).toBeEnabled();
  });

  it("renders consumers, bindings and the sandbox target derived from the API path", async () => {
    stubFetch(baseHandler());
    const user = userEvent.setup();
    renderConsumers();

    expect(
      await screen.findByRole("heading", { name: "Consumers, Credentials & Access Bindings" })
    ).toBeInTheDocument();
    expect(await screen.findByText("Orders Reader")).toBeInTheDocument();
    expect(screen.getAllByText("reader").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Try API" }));
    expect(screen.getByDisplayValue("/commerce/orders?env=prod&status=paid")).toBeInTheDocument();
    expect(screen.getByText("Data Plane Live Sandbox (/svc/* & /mcp)")).toBeInTheDocument();
  });

  it("creates a consumer with the entered name, kind and team", async () => {
    const fetchMock = stubFetch(
      baseHandler({
        onCreateConsumer: (body) => {
          const payload = body as Record<string, unknown>;
          expect(payload.name).toBe("Reporting Agent");
          expect(payload.kind).toBe("service");
          expect(payload.team).toBe("analytics");
          return jsonResponse({ ...consumer, id: "reporting" });
        },
      })
    );
    const user = userEvent.setup();
    renderConsumers();

    await screen.findByText("Orders Reader");
    await user.type(screen.getByPlaceholderText("Service or agent identifier"), "Reporting Agent");
    await user.selectOptions(screen.getByLabelText("Kind"), "service");
    await user.type(screen.getByLabelText("Owning team (optional)"), "analytics");
    await user.click(screen.getByRole("button", { name: "Create Consumer" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/consumers" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
  });

  it("shows an issued credential once and executes an MCP tools/call in the sandbox", async () => {
    const fetchMock = stubFetch(
      baseHandler({
        onMcpCall: (body) => {
          const payload = body as { params?: { arguments?: { apiId?: string } } };
          expect(payload.params?.arguments?.apiId).toBe("orders");
          return jsonResponse({ jsonrpc: "2.0", result: { rows: [] } });
        },
      })
    );
    const user = userEvent.setup();
    renderConsumers("test");

    await screen.findByText("Orders Reader");
    await user.click(screen.getByRole("button", { name: "Issue Key" }));
    expect(await screen.findByText("bsql_c_secret_value")).toBeInTheDocument();
    expect(screen.getByText(/Copy this bsql_c_\* secret now/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Use in Sandbox" }));
    expect(screen.getByDisplayValue("bsql_c_secret_value")).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "Execute MCP tools/call" }));
    await screen.findByText(/"rows": \[\]/);

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "http://data.local/mcp?env=test" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
  });

  it("saves the selected field scope and quota in the sandbox environment", async () => {
    const fetchMock = stubFetch(baseHandler());
    const user = userEvent.setup();
    renderConsumers("test");
    await user.click(await screen.findByRole("checkbox", { name: "id" }));
    await screen.findByText("Effective fields: id");
    const quota = screen.getByRole("spinbutton", { name: "Requested Quota (req/min)" });
    await user.clear(quota);
    await user.type(quota, "37");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved access for reader to orders in test.");
    const call = fetchMock.mock.calls.find(([url, init]) => url === "/api/v1/bindings" && init?.method === "POST");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      consumerId: "reader", apiId: "orders", environment: "test", allowedFields: ["id"], rateLimitPerMin: 37,
    });
  });
});
