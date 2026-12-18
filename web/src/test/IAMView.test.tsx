import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { AccountInfo, RolesPayload } from "../api/client";
import { PermissionProvider } from "../components/permissions";
import IAMView from "../views/IAMView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

const admin: AccountInfo = {
  id: "admin",
  name: "Platform Admin",
  kind: "human",
  roles: ["platform-admin"],
  team: "platform",
  department: "platform",
  region: "cn-east",
  status: "active",
};

const roles: RolesPayload = {
  permissions: [
    { key: "iam:manage", category: "IAM & Policy", label: "Manage IAM", description: "Manage accounts" },
    { key: "api:read", category: "Catalog", label: "Read APIs", description: "Read APIs" },
  ],
  builtin: [
    {
      id: "platform-admin",
      name: "Platform Admin",
      description: "Unrestricted administrator",
      permissions: ["iam:manage", "api:read"],
      createdBy: "system",
    },
  ],
  custom: [],
};

function baseHandler(overrides: { onCreateAccount?: (body: unknown) => Response } = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/accounts") return jsonResponse({ items: [admin] });
    if (method === "GET" && url === "/api/v1/roles") return jsonResponse(roles);
    if (method === "GET" && url === "/api/v1/policy") {
      return jsonResponse({
        policy: {
          version: "v1",
          adr: "0031",
          hash: "abc",
          rules: [{ id: "R2", outcome: "Approval", requiredRole: "reviewer", requiredCount: 1 }],
        },
      });
    }
    if (method === "GET" && url === "/api/v1/webhooks") return jsonResponse({ items: [] });
    if (method === "GET" && url === "/api/v1/accounts/admin/tokens") return jsonResponse({ items: [] });
    if (method === "POST" && url === "/api/v1/accounts/admin/tokens") {
      return jsonResponse({
        tokenId: "tok-1",
        accountId: "admin",
        name: "cli-workstation",
        prefix: "bsql_a_abcd",
        token: "bsql_a_secret",
      });
    }
    if (method === "POST" && url === "/api/v1/accounts") {
      return overrides.onCreateAccount
        ? overrides.onCreateAccount(JSON.parse(String(init.body)))
        : jsonResponse({ ...admin, id: "eng-1", name: "Engineer One" });
    }
    return undefined;
  };
}

function renderIAM(permissions: string[]) {
  return renderWithQueryClient(
    <PermissionProvider permissions={permissions}>
      <IAMView currentAccountId="admin" />
    </PermissionProvider>
  );
}

describe("IAMView", () => {
  it("renders accounts and the RBAC matrix for an IAM manager", async () => {
    stubFetch(baseHandler());
    renderIAM(["iam:manage"]);

    expect(
      await screen.findByRole("heading", { name: "Users, RBAC & Governance Policy" })
    ).toBeInTheDocument();
    expect(await screen.findByText("Platform Admin")).toBeInTheDocument();
    expect(await screen.findByText("admin")).toBeInTheDocument();
    expect(await screen.findByText("Active")).toBeInTheDocument();
    expect(await screen.findByText("Create / Update Account")).toBeInTheDocument();
    expect(await screen.findByText("Users & Tokens (1)")).toBeInTheDocument();
  });

  it("does not load accounts without iam:manage", async () => {
    stubFetch(baseHandler());
    renderIAM([]);

    await screen.findByRole("heading", { name: "Users, RBAC & Governance Policy" });
    const matrixTab = await screen.findByRole("tab", { name: "RBAC Roles & Matrix" });
    const usersTab = screen.getByRole("tab", { name: "Users & Tokens" });
    // The IAM tab bar keeps its pre-TabButton padding (px-3 py-1) and its uncounted label.
    expect(usersTab.className).toBe(
      "rounded-md px-3 py-1 text-xs font-medium transition bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs",
    );
    expect(matrixTab.className).toBe(
      "rounded-md px-3 py-1 text-xs font-medium transition text-[var(--text-muted)] hover:text-[var(--text-primary)]",
    );
    expect(screen.queryByText("Platform Admin")).not.toBeInTheDocument();
  });

  it("issues a personal author token from the users drawer", async () => {
    stubFetch(baseHandler());
    const user = userEvent.setup();
    renderIAM(["iam:manage"]);

    await screen.findByText("Platform Admin");
    await user.click(screen.getByRole("button", { name: /Tokens/ }));
    expect(await screen.findByText(/Personal Author Tokens/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Issue CLI Token/ }));
    expect(await screen.findByText("bsql_a_secret")).toBeInTheDocument();
  });

  it("creates an account with the entered roles", async () => {
    stubFetch(
      baseHandler({
        onCreateAccount: (body) => {
          const payload = body as Record<string, unknown>;
          expect(payload.name).toBe("Engineer One");
          expect(payload.roles).toEqual(["author"]);
          expect(payload.kind).toBe("human");
          return jsonResponse({ ...admin, id: "eng-1", name: "Engineer One", roles: ["author"] });
        },
      })
    );
    const user = userEvent.setup();
    renderIAM(["iam:manage"]);

    await screen.findByText("Create / Update Account");
    await user.type(screen.getByLabelText("Display Name"), "Engineer One");
    await user.click(screen.getByRole("button", { name: /Save Account/ }));

    expect(await screen.findByText("Saved account eng-1")).toBeInTheDocument();
    await waitFor(() => {
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/v1/accounts" && requestMethod((init as RequestInit) ?? {}) === "POST"
        )
      ).toBe(true);
    });
  });
});
