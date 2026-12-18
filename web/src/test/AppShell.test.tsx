import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "../App";
import type { SessionPayload } from "../api/client";
import DeviceAuthCard from "../components/app/DeviceAuthCard";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch } from "./helpers";

const session: SessionPayload = {
  authenticated: true,
  csrfToken: "test-csrf",
  account: {
    id: "admin",
    name: "Administrator",
    kind: "human",
    roles: ["platform-admin"],
    status: "active",
    permissions: ["*"],
  },
};

function mockShellApi(): void {
  stubFetch((url, init) => {
    if (requestMethod(init) !== "GET") return undefined;
    if (url === "/auth/session") return jsonResponse(session);
    if (url === "/api/v1/audit") return jsonResponse({ verified: true, count: 0, items: [] });
    if (url.startsWith("/api/v1/")) return jsonResponse({ items: [] });
    return undefined;
  });
}

describe("app shell", () => {
  it("shows short navigation labels and no decorative architecture copy", async () => {
    mockShellApi();
    renderWithQueryClient(<App />);

    const nav = await screen.findByRole("navigation", { name: "Main navigation" }, { timeout: 5000 });
    for (const label of [
      "Overview",
      "Catalog",
      "Studio",
      "Components",
      "Governance",
      "Datasources",
      "Consumers",
      "Users & roles",
      "Activity & audit",
    ]) {
      expect(within(nav).getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(
      within(nav).queryByRole("button", {
        name: /Observability & Audit|Users & RBAC|API Catalog & Docs|Consumers & Sandbox|API Studio|API Components/,
      })
    ).not.toBeInTheDocument();
    // The brand block is just the product name; the "Control Plane" caption is gone.
    expect(screen.queryByText("Control Plane")).not.toBeInTheDocument();
  });
});

describe("DeviceAuthCard", () => {
  it("approves a device code and returns to the overview", async () => {
    let body: unknown;
    stubFetch((url, init) => {
      if (requestMethod(init) === "POST" && url === "/auth/device/approve") {
        body = JSON.parse(String(init.body));
        return jsonResponse({ approved: true, userCode: "ABCD-1234" });
      }
      return undefined;
    });
    const onReturn = vi.fn();
    const user = userEvent.setup();
    render(<DeviceAuthCard initialCode="ABCD-1234" onReturn={onReturn} />);

    expect(screen.getByText("Device sign-in")).toBeInTheDocument();
    expect(screen.queryByText(/requesting an author token/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Device approved. Return to your terminal.")).toBeInTheDocument();
    expect(body).toEqual({ userCode: "ABCD-1234", approve: true });

    await user.click(screen.getByRole("button", { name: "Back to overview" }));
    expect(onReturn).toHaveBeenCalledOnce();
  });
});
