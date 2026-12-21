import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import OverviewView from "../views/OverviewView";
import { PermissionProvider } from "../components/permissions";
import { jsonResponse, renderWithQueryClient, stubFetch, type FetchHandler } from "./helpers";

const publishedAPI = {
  id: "orders",
  name: "Orders",
  environment: "prod",
  activeReleaseNo: 2,
  contract: {
    api: { id: "orders", name: "Orders", kind: "sql-read", method: "GET", path: "/orders" },
    fields: [],
    explicitFields: false,
    sideEffect: "read",
  },
};

const candidate = {
  id: "cand-1",
  apiId: "orders",
  environment: "prod",
  baseReleaseNo: 1,
  state: "PROPOSED",
  proposedBy: "alice",
  proposedVia: "cli",
  definitionHash: "h",
  policyHash: "p",
  createdAt: "2026-01-01T00:00:00Z",
};

const handler: FetchHandler = (url) => {
  if (url === "/api/v1/apis?published=true&view=catalog&env=prod") return jsonResponse({ items: [publishedAPI] });
  if (url === "/api/v1/candidates") {
    return jsonResponse({ items: [candidate, { ...candidate, id: "cand-2", state: "APPROVED" }] });
  }
  if (url === "/api/v1/my-apps?env=prod") {
    return jsonResponse({
      items: [
        {
          id: "app-1",
          name: "Reporting",
          team: "data",
          status: "active",
          bindings: [],
          requests: [
            {
              id: "req-1",
              consumerId: "app-1",
              apiId: "orders",
              environment: "prod",
              requestedFields: [],
              rateLimitPerMin: 60,
              state: "PENDING",
              requestedBy: "bob",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          ],
        },
      ],
    });
  }
  if (url === "/api/v1/apis") {
    return jsonResponse({
      items: [{ id: "orders", name: "Orders", draftUpdatedBy: "alice", draftDefinition: { sql: "x" }, definition: { sql: "y" } }],
    });
  }
  if (url === "/api/v1/invocations?limit=100") {
    return jsonResponse({
      items: [
        {
          id: "inv-2", apiId: "blocked", releaseNo: 1, environment: "prod", channel: "http",
          outcome: "denied", durationMs: 1, rowCount: 0, traceId: "t2", createdAt: "2026-01-01T00:00:01Z",
        },
        {
          id: "inv-1",
          apiId: "orders",
          releaseNo: 2,
          environment: "prod",
          channel: "http",
          outcome: "allow",
          durationMs: 12,
          rowCount: 3,
          traceId: "t1",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
  }
  if (url === "/api/v1/audit") {
    return jsonResponse({ verified: true, verifiedAt: "2026-01-01T00:00:00Z", count: 1, items: [] });
  }
  return undefined;
};

function renderOverview(onNavigate = vi.fn()) {
  renderWithQueryClient(
    <PermissionProvider permissions={["api:approve", "api:edit"]}>
      <OverviewView accountId="alice" onNavigate={onNavigate} />
    </PermissionProvider>
  );
  return onNavigate;
}

describe("OverviewView", () => {
  it("shows what is waiting for me and live APIs without runtime internals", async () => {
    stubFetch(handler);
    renderOverview();

    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(await screen.findByText("Audit verified")).toBeInTheDocument();

    for (const label of [
      "Pending approvals",
      "Awaiting activation",
      "Pending access requests",
      "Unfinished drafts",
      "My applications",
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.getByText("Pending approvals").closest("button")).toHaveTextContent("1");
    expect(screen.getByText("Unfinished drafts").closest("button")).toHaveTextContent("1");

    expect(await screen.findByText("v2")).toBeInTheDocument();
    expect(screen.getByText("Active APIs (1)")).toBeInTheDocument();
    expect(await screen.findByText("Denied")).toBeInTheDocument();
    expect(await screen.findByText("Allowed")).toBeInTheDocument();
    expect(screen.getByText(/3 rows/)).toBeInTheDocument();

    expect(screen.queryByText(/WASM/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/ADR-0031/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Integration Reference/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/curl/i)).not.toBeInTheDocument();
  });

  it("navigates to the governance queue from a pending count", async () => {
    stubFetch(handler);
    const onNavigate = renderOverview();
    const user = userEvent.setup();

    await screen.findByText("Pending approvals");
    await user.click(screen.getByText("Pending approvals").closest("button")!);
    expect(onNavigate).toHaveBeenCalledWith("governance");
  });
});
