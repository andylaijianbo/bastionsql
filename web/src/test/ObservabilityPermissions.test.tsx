import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PermissionProvider } from "../components/permissions";
import ObservabilityView from "../views/ObservabilityView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch } from "./helpers";

function mockObservabilityApi(): void {
  stubFetch((url, init) => {
    if (requestMethod(init) === "GET" && url === "/api/v1/invocations?limit=100") {
      return jsonResponse({ items: [] });
    }
    if (requestMethod(init) === "GET" && url === "/api/v1/audit") {
      return jsonResponse({ verified: true, count: 0, items: [] });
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

    await screen.findByText(/Recent Data Plane Invocations/);

    expect(screen.queryByRole("button", { name: /Import Snapshot JSON/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Export Portable Snapshot JSON/ })).not.toBeInTheDocument();
  });

  it("shows import and export actions when iam:manage is granted", async () => {
    mockObservabilityApi();
    renderObservability(["iam:manage"]);

    expect(await screen.findByRole("button", { name: /Import Snapshot JSON/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Export Portable Snapshot JSON/ })).toBeInTheDocument();
  });
});
