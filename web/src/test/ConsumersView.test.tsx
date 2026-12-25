import { screen, waitFor, within } from "@testing-library/react";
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
    if (method === "DELETE" && url === "/api/v1/bindings/bind-1") return jsonResponse({ revoked: true, id: "bind-1" });
    if (method === "POST" && url === "/api/v1/consumers/reader/status") {
      return jsonResponse({ ...consumer, status: JSON.parse(String(init.body)).status });
    }
    if (method === "DELETE" && url === "/api/v1/credentials/cred-1") return jsonResponse({ revoked: true, id: "cred-1" });
    if (method === "GET" && url === "/api/v1/system/info") {
      return jsonResponse({ role: "all", mode: "server", dataPlaneUrl: "http://data.local" });
    }
    if (method === "POST" && url === "/api/v1/consumers") {
      return overrides.onCreateConsumer
        ? overrides.onCreateConsumer(JSON.parse(String(init.body)))
        : jsonResponse(consumer);
    }
    if (method === "POST" && url === "/api/v1/consumers/reader/credentials") {
      return jsonResponse({ credentialId: "cred-2", token: "bsql_c_secret_value", prefix: "bsql_c_se", expiresAt: "2027-06-01T00:00:00Z", expiresInSeconds: 7776000 });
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
    await screen.findAllByText("Orders Reader");
    expect(await screen.findByText("id, order_no · 120/min")).toBeInTheDocument();
    for (const name of ["Create consumer", "Issue key", "Save", "Revoke key", "Revoke grant", "Grant access"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    await user.click(screen.getByRole("button", { name: "Try API" }));
    expect(await screen.findByRole("button", { name: "Run over MCP" })).toBeEnabled();
  });

  it("renders consumers, grants and the sandbox target derived from the API path", async () => {
    stubFetch(baseHandler());
    const user = userEvent.setup();
    renderConsumers();

    expect(
      await screen.findByRole("heading", { name: "Consumers" })
    ).toBeInTheDocument();
    expect((await screen.findAllByText("Orders Reader")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("reader").length).toBeGreaterThan(0);
    expect(await screen.findByText("workbench-key")).toBeInTheDocument();
    expect(screen.getByText("bsql_c_ab…")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try API" }));
    expect(screen.getByDisplayValue("/commerce/orders?env=prod&status=paid")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Sandbox" })).toBeInTheDocument();
  });

  it("creates a consumer from the create sheet with the entered name, kind and team", async () => {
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

    await screen.findAllByText("Orders Reader");
    expect(screen.queryByRole("dialog", { name: "Create consumer" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create consumer" }));
    const dialog = await screen.findByRole("dialog", { name: "Create consumer" });
    await user.type(within(dialog).getByPlaceholderText("Service or agent name"), "Reporting Agent");
    await user.selectOptions(within(dialog).getByLabelText("Kind"), "service");
    await user.type(within(dialog).getByLabelText("Team (optional)"), "analytics");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/consumers" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
    expect(await screen.findByText("Created Reporting Agent.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create consumer" })).not.toBeInTheDocument());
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

    await screen.findAllByText("Orders Reader");
    await user.click(screen.getByRole("button", { name: "Issue key" }));
    const dialog = await screen.findByRole("dialog", { name: "New key" });
    expect(await within(dialog).findByText("bsql_c_secret_value")).toBeInTheDocument();
    expect(within(dialog).getByText("Copy this key now. It won't be shown again.")).toBeInTheDocument();
    expect(within(dialog).getByText(/expires .*2027/)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Use in sandbox" }));
    expect(screen.getByDisplayValue("bsql_c_secret_value")).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "Run over MCP" }));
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

  it("marks an expired key and hides its revoke action", async () => {
    const expiredConsumer: ConsumerItem = {
      ...consumer,
      credentials: [
        { id: "cred-old", name: "old-key", prefix: "bsql_c_old", createdAt: "2025-01-01T00:00:00Z", expiresAt: "2025-02-01T00:00:00Z" },
      ],
    };
    const base = baseHandler();
    stubFetch((url, init) => {
      if (requestMethod(init) === "GET" && url === "/api/v1/consumers") return jsonResponse({ items: [expiredConsumer] });
      return base(url, init);
    });
    renderConsumers();
    await screen.findAllByText("Orders Reader");
    expect(screen.getByText("Expired")).toBeInTheDocument();
    expect(screen.getByText(/expires .*2025/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke key" })).not.toBeInTheDocument();
  });

  it("asks before disabling a consumer or revoking a key", async () => {
    const fetchMock = stubFetch(baseHandler());
    const user = userEvent.setup();
    renderConsumers();
    await screen.findAllByText("Orders Reader");

    await user.click(screen.getByRole("button", { name: "Disable" }));
    const disableDialog = await screen.findByRole("dialog", { name: "Disable Orders Reader?" });
    expect(fetchMock.mock.calls.some(([input]) => String(input) === "/api/v1/consumers/reader/status")).toBe(false);
    await user.click(within(disableDialog).getByRole("button", { name: "Disable" }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/consumers/reader/status" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });

    await user.click(await screen.findByRole("button", { name: "Revoke key" }));
    const revokeDialog = await screen.findByRole("dialog", { name: "Revoke workbench-key?" });
    expect(fetchMock.mock.calls.some(([input]) => String(input) === "/api/v1/credentials/cred-1")).toBe(false);
    await user.click(within(revokeDialog).getByRole("button", { name: "Revoke key" }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/credentials/cred-1" &&
            requestMethod((init as RequestInit) ?? {}) === "DELETE"
        )
      ).toBe(true);
    });
  });

  it("saves the selected field scope and quota in the sandbox environment", async () => {
    const fetchMock = stubFetch(baseHandler());
    const user = userEvent.setup();
    renderConsumers("test");
    await screen.findByText("No grants in test.");
    await user.click(screen.getByRole("button", { name: "Grant access" }));
    const dialog = await screen.findByRole("dialog", { name: "Grant access" });
    await user.click(await within(dialog).findByRole("checkbox", { name: "id" }));
    await within(dialog).findByText("Effective fields: id");
    const quota = within(dialog).getByRole("spinbutton", { name: "Rate limit (per minute)" });
    await user.clear(quota);
    await user.type(quota, "37");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Saved access for reader to orders in test.");
    const call = fetchMock.mock.calls.find(([url, init]) => url === "/api/v1/bindings" && init?.method === "POST");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      consumerId: "reader", apiId: "orders", environment: "test", allowedFields: ["id"], rateLimitPerMin: 37,
    });
  });
});
