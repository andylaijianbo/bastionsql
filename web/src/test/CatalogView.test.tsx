import { screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { PublishedAPIItem, AccessBindingItem, ConsumerItem, ReleaseEnvironment } from "../api/client";
import { PermissionProvider } from "../components/permissions";
import CatalogView from "../views/CatalogView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

const contract: PublishedAPIItem["contract"] = {
  api: {
    id: "orders",
    name: "Orders Query",
    kind: "sql-read",
    method: "GET",
    path: "/commerce/orders",
    toolset: "commerce",
  },
  sideEffect: "read",
  explicitFields: true,
  params: [{ name: "status", type: "STRING", required: false, example: "paid" }],
  fields: [
    { name: "id", type: "INTEGER", permission: "Allowed" },
    { name: "order_no", type: "TEXT", permission: "Allowed" },
  ],
};

const apiItem: PublishedAPIItem = {
  id: "orders",
  name: "Orders Query",
  activeReleaseNo: 1,
  environment: "prod",
  contract,
};

const inventory: PublishedAPIItem = {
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

function renderCatalog(onNavigate = vi.fn()) {
  function Catalog() {
    const [env, setEnv] = useState<ReleaseEnvironment>("prod");
    const [id, setId] = useState("");
    const [app, setApp] = useState("");
    return <CatalogView selectedApp={app} onAppChange={setApp} key={env} onNavigate={onNavigate} env={env} onEnvChange={(next) => { setId(""); setEnv(next); }} selectedId={id} onSelect={setId} />;
  }
  renderWithQueryClient(
    <PermissionProvider permissions={["api:read", "access:request"]}>
      <Catalog />
    </PermissionProvider>
  );
  return onNavigate;
}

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
    renderCatalog();

    expect(
      await screen.findByRole("heading", { name: "API catalog" })
    ).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Orders Query" })).toBeInTheDocument();
    expect(await screen.findByText("http://data.local/svc/commerce/orders?env=prod")).toBeInTheDocument();
    expect(await screen.findByText("Fields granted to Orders Reader")).toBeInTheDocument();
    expect(await screen.findByRole("button", {name: "Try in sandbox"})).toBeEnabled();
  });

  it("switches the next action and field scope with the selected application", async () => {
    stubFetch(baseHandler());
    const navigate = renderCatalog();
    const user = userEvent.setup();
    await screen.findByText("Fields granted to Orders Reader");
    await user.selectOptions(screen.getByRole("combobox", {name:"Application"}), "other");
    expect(screen.queryByText("Fields granted to Orders Reader")).toBeNull();
    expect(screen.queryByRole("button", {name:"Try in sandbox"})).toBeNull();
    await user.click(screen.getByRole("button", {name:"Request progress"}));
    expect(navigate).toHaveBeenCalledWith("my-apps","orders","prod","other");
    await user.selectOptions(screen.getByRole("combobox", {name:"Environment"}), "test");
    expect(await screen.findByRole("button", {name:"Request access"})).toBeEnabled();
    expect(screen.getByRole("combobox", {name:"Application"})).toHaveValue("other");
  });

  it("switches documentation tabs to the MCP contract", async () => {
    stubFetch(baseHandler());
    const user = userEvent.setup();
    renderCatalog();

    await screen.findByRole("heading", { name: "Orders Query" });
    await user.click(screen.getByRole("tab", { name: "MCP" }));

    expect(await screen.findByText("http://data.local/mcp?env=prod")).toBeInTheDocument();
    expect((await screen.findAllByText(/bastion_invoke_api/)).length).toBeGreaterThan(0);
  });

  it("keeps the request sheet open and shows the error when the request is rejected", async () => {
    stubFetch(baseHandler({
      onSubmitAccessRequest: () => jsonResponse({ error: { code: "VALIDATION", message: "Reason is required" } }, 400),
    }));
    const user = userEvent.setup();
    renderCatalog();

    await screen.findByRole("heading", { name: "Orders Query" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Environment" }), "test");
    await user.click(await screen.findByRole("button", { name: "Request access" }));
    const dialog = await screen.findByRole("dialog", { name: "Request access" });
    await user.type(within(dialog).getByPlaceholderText("What is it for?"), "Reporting");
    await user.click(within(dialog).getByRole("button", { name: /Submit request/ }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Reason is required");
    expect(screen.getByRole("dialog", { name: "Request access" })).toBeInTheDocument();
  });

  it("keeps the filtered release and environment for viewer requests and sandbox navigation", async () => {
    const fetchMock = stubFetch(baseHandler({
      onSubmitAccessRequest: (body) => {
        const payload = body as Record<string, unknown>;
        expect(payload.consumerId).toBe("reader");
        expect(payload.apiId).toBe("inventory-restock");
        expect(payload.environment).toBe("test");
        expect(payload.requestedFields).toEqual(["sku"]);
        expect(payload.reason).toBe("Quarterly reporting");
        return jsonResponse({ id: "req-1", state: "PENDING" });
      },
    }));
    const user = userEvent.setup();
    const navigate = renderCatalog();

    await screen.findByRole("heading", { name: "Orders Query" });
    await user.click(await screen.findByRole("button", { name: "Try in sandbox" }));
    expect(navigate).toHaveBeenCalledWith("consumers", "orders", "prod", "reader");
    await user.selectOptions(screen.getByRole("combobox", { name: "Environment" }), "test");
    await user.type(screen.getByRole("textbox", { name: /Search APIs/ }), "inventory");
    await screen.findByRole("heading", { name: "Inventory Restock" });
    expect(screen.getByText("http://data.local/svc/inventory/restock?env=test")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Inventory Restock.*POST/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "Try in sandbox" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Request access" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Request access" }));
    const dialog = await screen.findByRole("dialog", { name: "Request access" });
    expect(within(dialog).getByText("Inventory Restock · test · reader")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("checkbox", { name: "sku" }));

    await user.type(
      within(dialog).getByPlaceholderText("What is it for?"),
      "Quarterly reporting"
    );
    expect(within(dialog).getByText(/bastionsql catalog request-access/)).toHaveTextContent("--fields 'sku' --reason 'Quarterly reporting'");
    await user.click(within(dialog).getByRole("button", { name: /Submit request/ }));

    expect(
      await screen.findByText("Request submitted for review.")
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
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/invocations"))).toBe(false);
    await user.selectOptions(screen.getByRole("combobox", { name: "Environment" }), "dev");
    expect(await screen.findByText("No API is published in dev.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Request access" })).toBeNull();
  });
});

interface HandlerOverrides {
  onSubmitAccessRequest?: (body: unknown) => Response;
}

function baseHandler(overrides: HandlerOverrides = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/apis?published=true&view=catalog&env=prod") return jsonResponse({ items: [apiItem] });
    if (method === "GET" && url === "/api/v1/apis?published=true&view=catalog&env=test") return jsonResponse({ items: [{ ...apiItem, environment: "test" }, inventory] });
    if (method === "GET" && url === "/api/v1/apis?published=true&view=catalog&env=dev") return jsonResponse({ items: [] });
    if (method === "GET" && url === "/api/v1/catalog/field-scope?apiId=inventory-restock&env=test&field=sku") {
      return jsonResponse({ fields: inventory.contract.fields, explicitFields: true, releaseNo: 2 });
    }
    if (method === "GET" && url.startsWith("/api/v1/my-apps?env=")) return jsonResponse({items: [
      {...consumer, bindings: url.endsWith("prod") ? [binding] : [], requests: []},
      {...consumer, id:"other", name:"Other app", bindings: [], requests: url.endsWith("prod") ? [{id:"req", apiId:"orders", state:"PENDING"}] : []},
    ]});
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
