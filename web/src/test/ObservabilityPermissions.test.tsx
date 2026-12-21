import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { AuditEventItem, InvocationItem } from "../api/client";
import { PermissionProvider } from "../components/permissions";
import ObservabilityView from "../views/ObservabilityView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch } from "./helpers";

const invocation: InvocationItem = {
  id: "inv-1",
  consumerId: "acceptance-runner",
  apiId: "commerce-orders",
  releaseNo: 0,
  environment: "prod",
  channel: "http",
  outcome: "allow",
  durationMs: 12,
  rowCount: 5,
  traceId: "trace-abc",
  createdAt: "2026-12-18T10:00:00Z",
};

const deniedInvocation: InvocationItem = {
  id: "inv-2",
  consumerId: "acceptance-runner",
  apiId: "inventory-restock",
  releaseNo: 0,
  environment: "prod",
  channel: "mcp",
  outcome: "denied",
  errorCode: "FORBIDDEN",
  durationMs: 3,
  rowCount: 1,
  traceId: "trace-def",
  createdAt: "2026-12-18T10:02:00Z",
};

const auditEvent: AuditEventItem = {
  seq: 7,
  eventId: "evt_1",
  actorId: "admin",
  action: "auth.login",
  resourceType: "session",
  resourceId: "sess_9f3a",
  summary: "User signed in to Control Plane",
  prevHash: "prev-hash",
  eventHash: "hmac-sha-256-deadbeef",
  createdAt: "2026-12-18T10:01:00Z",
};

function mockObservabilityApi(
  options: { full?: { verified: boolean; verifyError?: string; missingGovernanceAudit: { action: string; resource: string }[] }; invocations?: InvocationItem[]; audit?: AuditEventItem[]; trace?: InvocationItem[] } = {},
): void {
  const invocations = options.invocations ?? [];
  const audit = options.audit ?? [];
  stubFetch((url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/invocations?limit=100") {
      return jsonResponse({ items: invocations });
    }
    if (method === "GET" && url.startsWith("/api/v1/invocations?traceId=")) {
      return jsonResponse({ items: options.trace ?? [] });
    }
    if (url === "/api/v1/audit?full=true" && options.full) {
      return jsonResponse({ ...options.full, verifiedAt: "2026-12-21T00:00:00Z", count: audit.length, items: audit });
    }
    if (method === "GET" && url === "/api/v1/audit") {
      return jsonResponse({ verified: true, count: audit.length, items: audit });
    }
    return undefined;
  });
}

function renderObservability(permissions: string[]) {
  return renderWithQueryClient(
    <PermissionProvider permissions={permissions}>
      <ObservabilityView />
    </PermissionProvider>
  );
}

describe("permission-gated snapshot actions", () => {
  it("hides import and export actions when iam:manage is absent", async () => {
    mockObservabilityApi();
    renderObservability([]);

    await screen.findByRole("heading", { name: "Activity & audit" });

    expect(screen.queryByRole("button", { name: "Import snapshot" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Export snapshot" })).not.toBeInTheDocument();
  });

  it("shows import and export actions when iam:manage is granted", async () => {
    mockObservabilityApi();
    renderObservability(["iam:manage"]);

    expect(await screen.findByRole("button", { name: "Import snapshot" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export snapshot" })).toBeInTheDocument();
  });
});

describe("activity and audit", () => {
  it("replaces the earlier success when a full check fails with no missing evidence", async () => {
    mockObservabilityApi({ full: { verified: false, verifyError: "Chain check failed", missingGovernanceAudit: [] } });
    renderObservability(["iam:manage"]);
    await screen.findByText("Audit Hash Chain Verified");
    await userEvent.click(screen.getByRole("button", { name: "Reconcile audit" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Chain check failed");
    expect(screen.queryByText("Audit Hash Chain Verified")).not.toBeInTheDocument();
    expect(screen.getByText(/Missing audit evidence.*0/)).toBeInTheDocument();
  });

  it("shows missing evidence independently of a successful chain check", async () => {
    mockObservabilityApi({ full: { verified: true, missingGovernanceAudit: [{ action: "approve", resource: "candidate-1" }] } });
    renderObservability(["iam:manage"]);
    await userEvent.click(await screen.findByRole("button", { name: "Reconcile audit" }));
    expect(await screen.findByText(/candidate-1/)).toBeInTheDocument();
    expect(screen.queryByText("Audit Chain Integrity Failure")).not.toBeInTheDocument();
    expect(screen.getByText(/Missing audit evidence.*1/)).toBeInTheDocument();
  });

  it("shows translated outcomes and row counts, hiding consumer and release until details open", async () => {
    mockObservabilityApi({ invocations: [invocation, deniedInvocation] });
    const user = userEvent.setup();
    renderObservability(["iam:manage"]);

    const table = await screen.findByRole("table");
    await within(table).findByText("commerce-orders");

    expect(within(table).getByText("Allowed")).toBeInTheDocument();
    expect(within(table).getByText("Denied")).toBeInTheDocument();
    expect(within(table).getByText("FORBIDDEN")).toBeInTheDocument();
    expect(within(table).getByText("5 rows")).toBeInTheDocument();
    expect(within(table).getByText("1 row")).toBeInTheDocument();

    // Internal identifiers stay out of the row summary.
    expect(screen.queryByText(/acceptance-runner/)).not.toBeInTheDocument();
    expect(screen.queryByText(/prod · v0/)).not.toBeInTheDocument();

    await user.click(within(table).getByRole("button", { name: "Show details for commerce-orders" }));
    expect(within(table).getByText("acceptance-runner")).toBeInTheDocument();
    expect(within(table).getByText("prod · v0")).toBeInTheDocument();
  });

  it("moves session ids and event hashes into the audit row detail", async () => {
    mockObservabilityApi({ audit: [auditEvent] });
    const user = userEvent.setup();
    renderObservability(["iam:manage"]);

    await screen.findByText("auth.login");
    expect(screen.getByText("admin")).toBeInTheDocument();
    expect(screen.queryByText(/hmac-sha-256-deadbeef/)).not.toBeInTheDocument();
    expect(screen.queryByText(/sess_9f3a/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /auth\.login/ }));

    expect(screen.getByText("session:sess_9f3a")).toBeInTheDocument();
    expect(screen.getByText("hmac-sha-256-deadbeef")).toBeInTheDocument();
    expect(screen.getByText("User signed in to Control Plane")).toBeInTheDocument();
  });

  it("looks up an exact trace and returns to recent invocations", async () => {
    mockObservabilityApi({ invocations: [invocation], trace: [deniedInvocation] });
    const user = userEvent.setup();
    renderObservability(["iam:manage"]);

    await screen.findByText("commerce-orders");
    await user.type(screen.getByLabelText("Trace ID"), "trace-abc");
    await user.click(screen.getByRole("button", { name: "Find trace" }));

    expect(await screen.findByRole("heading", { name: "Invocations for trace-abc (1)" })).toBeInTheDocument();
    expect(screen.getByText("inventory-restock")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Back to recent calls" }));
    expect(await screen.findByText("commerce-orders")).toBeInTheDocument();
    expect(screen.queryByText("inventory-restock")).not.toBeInTheDocument();
  });
});
