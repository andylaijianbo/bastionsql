import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { AccessBindingItem, APIListItem, ConsumerItem } from "../api/client";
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

const apiItem: APIListItem = {
  id: "orders",
  name: "Orders Query",
  activeReleaseNo: 1,
  definition: {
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

function baseHandler(overrides: HandlerOverrides = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/consumers") return jsonResponse({ items: [consumer] });
    if (method === "GET" && url === "/api/v1/bindings") return jsonResponse({ items: [binding] });
    if (method === "GET" && url === "/api/v1/apis") return jsonResponse({ items: [apiItem] });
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
    if (method === "POST" && url === "http://data.local/mcp?env=prod") {
      return overrides.onMcpCall
        ? overrides.onMcpCall(JSON.parse(String(init.body)))
        : jsonResponse({ jsonrpc: "2.0", result: { ok: true } });
    }
    return undefined;
  };
}

describe("ConsumersView", () => {
  it("renders consumers, bindings and the sandbox target derived from the API path", async () => {
    stubFetch(baseHandler());
    renderWithQueryClient(<ConsumersView />);

    expect(
      await screen.findByRole("heading", { name: "Consumers, Credentials & Access Bindings" })
    ).toBeInTheDocument();
    expect(await screen.findByText("Orders Reader")).toBeInTheDocument();
    expect(screen.getAllByText("reader").length).toBeGreaterThan(0);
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
    renderWithQueryClient(<ConsumersView />);

    await screen.findByText("Orders Reader");
    await user.type(screen.getByPlaceholderText("Service or agent identifier"), "Reporting Agent");
    await user.selectOptions(screen.getAllByRole("combobox")[0], "service");
    await user.type(screen.getByPlaceholderText("Owning team (optional)"), "analytics");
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
    renderWithQueryClient(<ConsumersView />);

    await screen.findByText("Orders Reader");
    await user.click(screen.getByRole("button", { name: "Issue Key" }));
    expect(await screen.findByText("bsql_c_secret_value")).toBeInTheDocument();
    expect(screen.getByText(/Copy this bsql_c_\* secret now/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Execute MCP tools/call" }));
    await screen.findByText(/"rows": \[\]/);

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "http://data.local/mcp?env=prod" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
  });
});
