import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { AccessRequestItem, CandidateItem } from "../api/client";
import GovernanceView from "../views/GovernanceView";
import { PermissionProvider } from "../components/permissions";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

const candidate: CandidateItem = {
  id: "cand-1",
  apiId: "orders",
  environment: "prod",
  baseReleaseNo: 1,
  state: "PROPOSED",
  proposedBy: "alice",
  proposedVia: "cli",
  definitionHash: "def-hash",
  policyHash: "policy-hash",
  risk: {
    riskLevel: "MEDIUM",
    requiredRole: "reviewer",
    ruleHits: ["RISK_SQL_TEMPLATE_MODIFIED"],
    reasons: [{ code: "RISK_SQL_TEMPLATE_MODIFIED" }],
    diff: { sqlChanged: true },
    acceptance: {
      executedAt: "2026-01-01T00:00:00Z",
      passed: true,
      cases: [{ name: "http_get", passed: true, httpStatus: 200, httpOk: true, mcpOk: true }],
    },
  },
  createdAt: "2026-01-01T00:00:00Z",
};

const failedCandidate: CandidateItem = {
  ...candidate,
  risk: {
    ...candidate.risk!,
    acceptance: {
      executedAt: "2026-01-01T00:00:00Z",
      passed: false,
      cases: [
        {
          name: "http_get",
          passed: false,
          httpStatus: 200,
          httpOk: true,
          mcpOk: true,
          httpPassed: false,
          mcpPassed: true,
          error: "http: expected >= 1 row(s), got 0",
        },
      ],
    },
  },
};

const accessRequest: AccessRequestItem = {
  id: "req-1",
  consumerId: "reader",
  apiId: "orders",
  environment: "prod",
  requestedFields: ["id", "order_no"],
  rateLimitPerMin: 120,
  reason: "Quarterly reporting",
  state: "PENDING",
  requestedBy: "bob",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

interface HandlerOverrides {
  candidate?: CandidateItem;
  onApproveCandidate?: (body: unknown) => Response;
  onApproveAccess?: (body: unknown) => Response;
}

function baseHandler(overrides: HandlerOverrides = {}): FetchHandler {
  const current = overrides.candidate ?? candidate;
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/candidates") return jsonResponse({ items: [current] });
    if (method === "GET" && url === "/api/v1/access-requests") {
      return jsonResponse({ items: [accessRequest] });
    }
    if (method === "GET" && url === "/api/v1/release-batches") return jsonResponse({ items: [] });
    if (method === "GET" && url === "/api/v1/grant-reviews?env=prod") return jsonResponse({ items: [] });
    if (method === "POST" && url === "/api/v1/candidates/cand-1/approve") {
      return overrides.onApproveCandidate
        ? overrides.onApproveCandidate(JSON.parse(String(init.body)))
        : jsonResponse({ ...current, state: "APPROVED" });
    }
    if (method === "POST" && url === "/api/v1/access-requests/req-1/approve") {
      return overrides.onApproveAccess
        ? overrides.onApproveAccess(JSON.parse(String(init.body)))
        : jsonResponse({ request: { ...accessRequest, state: "APPROVED" } });
    }
    return undefined;
  };
}

function approvedCalls(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls.filter(
    ([input, init]) =>
      String(input) === "/api/v1/candidates/cand-1/approve" && requestMethod((init as RequestInit) ?? {}) === "POST"
  );
}

describe("GovernanceView", () => {
  it("keeps review drafts separate when both queues contain the same ID", async () => {
    stubFetch(baseHandler({ candidate: { ...candidate, id: accessRequest.id } }));
    const user = userEvent.setup();
    renderWithQueryClient(<GovernanceView />);
    const comment = () => screen.getByPlaceholderText("Review comment (optional)");
    await screen.findByText(/alice/);
    await user.type(comment(), "release only");
    await user.click(screen.getByRole("tab", { name: /Access requests/ }));
    await screen.findByText("Quarterly reporting");
    expect(comment()).toHaveValue("");
    await user.type(comment(), "grant only");
    await user.click(screen.getByRole("tab", { name: /Candidates/ }));
    expect(comment()).toHaveValue("release only");
  });

  it("keeps both cards locked during concurrent decisions", async () => {
    const fallback = baseHandler();
    const fetchMock = stubFetch((url, init) =>
      url === "/api/v1/candidates"
        ? jsonResponse({ items: [candidate, { ...candidate, id: "cand-2" }] })
        : fallback(url, init)
    );
    const user = userEvent.setup();
    renderWithQueryClient(<GovernanceView />);
    const approve = await screen.findAllByRole("button", { name: "Approve" });
    const decision = () => {
      let finish!: () => void;
      const response = new Promise<Response>((resolve) => {
        finish = () => resolve(jsonResponse({ ...candidate, state: "APPROVED" }));
      });
      fetchMock.mockReturnValueOnce(response);
      return finish;
    };
    const finishFirst = decision();
    const finishSecond = decision();
    await user.click(approve[0]);
    await user.click(approve[1]);
    const reject = screen.getAllByRole("button", { name: "Request changes" });
    try {
      expect(reject[0]).toBeDisabled();
      expect(reject[1]).toBeDisabled();
      finishFirst();
      await waitFor(() => expect(reject[0]).toBeEnabled());
      expect(reject[1]).toBeDisabled();
    } finally {
      finishFirst();
      finishSecond();
    }
    await waitFor(() => expect(reject[1]).toBeEnabled());
  });

  it("renders a candidate with risk evaluation and dual-channel acceptance", async () => {
    stubFetch(baseHandler());
    renderWithQueryClient(<GovernanceView />);

    expect(await screen.findByRole("heading", { name: "Governance" })).toBeInTheDocument();
    expect(await screen.findByText(/alice/)).toBeInTheDocument();
    expect(screen.getAllByText("Proposed").length).toBeGreaterThan(0);
    expect(screen.getByText("Impact & risk")).toBeInTheDocument();
    expect(screen.getByText("SQL changed")).toBeInTheDocument();
    expect(screen.getByText("PASS")).toBeInTheDocument();
    expect(screen.getByText("http_get")).toBeInTheDocument();
    expect(screen.getByText("HTTP ok · MCP ok")).toBeInTheDocument();
  });

  it("approves a candidate with the review comment", async () => {
    const fetchMock = stubFetch(
      baseHandler({
        onApproveCandidate: (body) => {
          expect((body as Record<string, unknown>).comment).toBe("Looks good");
          return jsonResponse({ ...candidate, state: "APPROVED" });
        },
      })
    );
    const user = userEvent.setup();
    renderWithQueryClient(<GovernanceView />);

    await screen.findByText(/alice/);
    await user.type(screen.getByPlaceholderText("Review comment (optional)"), "Looks good");
    await user.click(screen.getByRole("button", { name: "Approve" }));

    expect(await screen.findByText("Approved cand-1")).toBeInTheDocument();
    await waitFor(() => expect(approvedCalls(fetchMock)).toHaveLength(1));
  });

  it("asks before approving a candidate whose acceptance failed", async () => {
    const fetchMock = stubFetch(baseHandler({ candidate: failedCandidate }));
    const user = userEvent.setup();
    renderWithQueryClient(<GovernanceView />);

    expect(await screen.findByText("No rows returned (expected at least 1)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve" }));

    const dialog = await screen.findByRole("dialog", { name: "Acceptance failed" });
    expect(dialog).toHaveTextContent("This candidate failed acceptance. Approve it anyway?");
    expect(approvedCalls(fetchMock)).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Approve anyway" }));

    expect(await screen.findByText("Approved cand-1")).toBeInTheDocument();
    await waitFor(() => expect(approvedCalls(fetchMock)).toHaveLength(1));
  });

  it("leaves the candidate unapproved when the failure warning is cancelled", async () => {
    const fetchMock = stubFetch(baseHandler({ candidate: failedCandidate }));
    const user = userEvent.setup();
    renderWithQueryClient(<GovernanceView />);

    await screen.findByText("No rows returned (expected at least 1)");
    await user.click(screen.getByRole("button", { name: "Approve" }));
    await screen.findByRole("dialog", { name: "Acceptance failed" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Acceptance failed" })).not.toBeInTheDocument()
    );
    expect(approvedCalls(fetchMock)).toHaveLength(0);
  });

  it("switches to access requests and grants the binding on approval", async () => {
    const fetchMock = stubFetch(baseHandler());
    const user = userEvent.setup();
    renderWithQueryClient(<GovernanceView />);

    await screen.findByText(/alice/);
    await user.click(screen.getByRole("tab", { name: /Access requests/ }));

    expect(await screen.findByText("Quarterly reporting")).toBeInTheDocument();
    expect(screen.getByText(/120\/min/)).toBeInTheDocument();
    expect(screen.getAllByText("reader").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Approve access" }));

    expect(await screen.findByText("Gave reader access to orders")).toBeInTheDocument();
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/access-requests/req-1/approve" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
  });

  it("keeps release batches and grant reviews reachable from the same tab row", async () => {
    stubFetch(baseHandler());
    const user = userEvent.setup();
    renderWithQueryClient(
      <PermissionProvider permissions={["api:approve", "api:edit"]}>
        <GovernanceView />
      </PermissionProvider>
    );

    await screen.findByText(/alice/);
    await user.click(screen.getByRole("tab", { name: "Batches" }));
    expect(await screen.findByText("No release batches yet")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Reviews" }));
    expect(await screen.findByText("No matching grants")).toBeInTheDocument();
  });
});
