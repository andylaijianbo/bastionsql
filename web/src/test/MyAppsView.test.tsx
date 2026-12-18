import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApplicationAccess, PublishedAPIItem, ReleaseEnvironment } from "../api/client";
import { PermissionProvider } from "../components/permissions";
import MyAppsView from "../views/MyAppsView";
import { jsonResponse, renderWithQueryClient, stubFetch } from "./helpers";

const release: PublishedAPIItem = {
  id: "orders",
  name: "Orders Query",
  activeReleaseNo: 1,
  environment: "prod",
  contract: {
    api: { id: "orders", name: "Orders Query", kind: "sql-read", method: "GET", path: "/commerce/orders" },
    sideEffect: "read",
    explicitFields: true,
    fields: [{ name: "id", type: "INTEGER", permission: "Allowed" }],
  },
};

const app: ApplicationAccess = {
  id: "reader",
  name: "Orders Reader",
  team: "commerce",
  status: "active",
  bindings: [
    {
      id: "bind-1",
      consumerId: "reader",
      apiId: "orders",
      environment: "prod",
      allowedFields: ["id"],
      rateLimitPerMin: 120,
      approvedBy: "admin",
      expiresAt: "2030-01-01T00:00:00Z",
    },
  ],
  requests: [
    {
      id: "req-1",
      consumerId: "reader",
      apiId: "inventory-restock",
      environment: "prod",
      requestedFields: ["sku"],
      rateLimitPerMin: 60,
      state: "PENDING",
      requestedBy: "reader",
      createdAt: "2026-01-02T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    },
  ],
  notices: [
    {
      id: "expiry_bind-1",
      apiId: "orders",
      actor: "governance",
      message: "2027-01-01T00:00:00Z",
      createdAt: "2026-01-03T00:00:00Z",
    },
  ],
};

function renderMyApps(env: ReleaseEnvironment = "prod") {
  const onSelect = vi.fn();
  const onEnvChange = vi.fn();
  const onSandbox = vi.fn();
  renderWithQueryClient(
    <PermissionProvider permissions={["access:request"]}>
      <MyAppsView environment={env} onSelect={onSelect} onEnvChange={onEnvChange} onSandbox={onSandbox} />
    </PermissionProvider>
  );
  return { onSelect, onEnvChange, onSandbox };
}

function stubAppsApi() {
  stubFetch((url) => {
    if (url === "/api/v1/my-apps?env=prod") return jsonResponse({ items: [app] });
    if (url === "/api/v1/apis?published=true&view=catalog&env=prod") return jsonResponse({ items: [release] });
    return undefined;
  });
}

describe("MyAppsView", () => {
  it("lists grants and requests together under the selected application", async () => {
    stubAppsApi();
    renderMyApps();

    expect(await screen.findByRole("heading", { name: "My applications" })).toBeInTheDocument();
    expect(await screen.findByRole("combobox", { name: "Application" })).toHaveValue("reader");
    const access = await screen.findByRole("heading", { name: "Access" });
    const panel = access.closest("section") as HTMLElement;
    expect(within(panel).getByRole("button", { name: /Orders Query/ })).toHaveAttribute("aria-expanded", "false");
    expect(within(panel).getByText("120/min")).toBeInTheDocument();
    expect(within(panel).getByText("Active")).toBeInTheDocument();
    expect(within(panel).getByText("inventory-restock")).toBeInTheDocument();
    expect(within(panel).getByText("Pending")).toBeInTheDocument();
    expect(within(panel).getByText("sku · 60/min")).toBeInTheDocument();
    expect(screen.getByText(/Access expires on/)).toBeInTheDocument();
  });

  it("lets the application be switched from the header", async () => {
    stubFetch((url) => {
      if (url === "/api/v1/my-apps?env=prod") return jsonResponse({ items: [app, { ...app, id: "writer", name: "Orders Writer", bindings: [], requests: [] }] });
      if (url === "/api/v1/apis?published=true&view=catalog&env=prod") return jsonResponse({ items: [release] });
      return undefined;
    });
    const user = userEvent.setup();
    const { onSelect } = renderMyApps();

    await user.selectOptions(await screen.findByRole("combobox", { name: "Application" }), "writer");
    expect(onSelect).toHaveBeenCalledWith("writer");
  });
});
