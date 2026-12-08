import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { AccessRequestItem, CandidateItem } from "../api/client";
import GovernanceView from "../views/GovernanceView";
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
  onApproveCandidate?: (body: unknown) => Response;
  onApproveAccess?: (body: unknown) => Response;
}

function baseHandler(overrides: HandlerOverrides = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/candidates") return jsonResponse({ items: [candidate] });
    if (method === "GET" && url === "/api/v1/access-requests") {
      return jsonResponse({ items: [accessRequest] });
    }
    if (method === "POST" && url === "/api/v1/candidates/cand-1/approve") {
      return overrides.onApproveCandidate
        ? overrides.onApproveCandidate(JSON.parse(String(init.body)))
        : jsonResponse({ ...candidate, state: "APPROVED" });
    }
    if (method === "POST" && url === "/api/v1/access-requests/req-1/approve") {
      return overrides.onApproveAccess
        ? overrides.onApproveAccess(JSON.parse(String(init.body)))
        : jsonResponse({ request: { ...accessRequest, state: "APPROVED" } });
    }
    return undefined;
  };
}

describe("GovernanceView", () => {
  it("renders a candidate with risk evaluation and dual-channel acceptance", async () => {
    stubFetch(baseHandler());
    renderWithQueryClient(<GovernanceView />);

    expect(
      await screen.findByRole("heading", { name: "Human Approval & Release Queue" })
    ).toBeInTheDocument();
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getAllByText("PROPOSED").length).toBeGreaterThan(0);
    expect(screen.getByText("Impact & Risk Evaluation")).toBeInTheDocument();
    expect(screen.getByText("SQL template modified")).toBeInTheDocument();
    expect(screen.getByText("PASS")).toBeInTheDocument();
    expect(screen.getByText("http_get")).toBeInTheDocument();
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

    await screen.findByText("alice");
    await user.type(screen.getByPlaceholderText("Review comment (optional)"), "Looks good");
    await user.click(screen.getByRole("button", { name: "Approve" }));

    expect(await screen.findByText("Approved cand-1")).toBeInTheDocument();
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/candidates/cand-1/approve" &&
            requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
  });

  it("switches to access requests and grants the binding on approval", async () => {
    const fetchMock = stubFetch(baseHandler());
    const user = userEvent.setup();
    renderWithQueryClient(<GovernanceView />);

    await screen.findByText("alice");
    await user.click(screen.getByRole("tab", { name: /Access Requests/ }));

    expect(await screen.findByText("Quarterly reporting")).toBeInTheDocument();
    expect(screen.getByText("120/min")).toBeInTheDocument();
    expect(screen.getAllByText("reader").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Approve & Grant Binding" }));

    expect(
      await screen.findByText("Approved & granted binding for reader -> orders")
    ).toBeInTheDocument();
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
});
