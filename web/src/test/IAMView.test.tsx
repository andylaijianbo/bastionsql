import { screen, waitFor, within } from "@testing-library/react";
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

const engineer: AccountInfo = {
  id: "eng-1",
  name: "Engineer One",
  kind: "human",
  roles: ["author"],
  team: "platform",
  department: "engineering",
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

interface HandlerOptions {
  initialAccounts?: AccountInfo[];
  onCreateAccount?: (body: Record<string, unknown>) => Response;
  onCreateToken?: (body: Record<string, unknown>) => Response;
  onCreateWebhook?: (body: Record<string, unknown>) => Response;
}

function baseHandler(options: HandlerOptions = {}): FetchHandler {
  let accounts = (options.initialAccounts ?? [admin]).map((account) => ({ ...account }));
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/accounts") return jsonResponse({ items: accounts });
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
    if (method === "GET" && url === "/api/v1/accounts/eng-1/tokens") return jsonResponse({ items: [] });
    if (method === "POST" && url === "/api/v1/accounts") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (options.onCreateAccount) return options.onCreateAccount(body);
      const saved: AccountInfo = {
        ...engineer,
        id: String(body.id || "eng-1"),
        name: String(body.name),
        kind: String(body.kind || "human"),
        roles: body.roles as string[],
      };
      accounts = [...accounts.filter((account) => account.id !== saved.id), saved];
      return jsonResponse(saved);
    }
    const statusMatch = /^\/api\/v1\/accounts\/([^/]+)\/status$/.exec(url);
    if (method === "POST" && statusMatch) {
      const id = decodeURIComponent(statusMatch[1]);
      const body = JSON.parse(String(init.body)) as { status: "active" | "disabled" };
      accounts = accounts.map((account) => (account.id === id ? { ...account, status: body.status } : account));
      return jsonResponse(accounts.find((account) => account.id === id));
    }
    if (method === "POST" && url === "/api/v1/accounts/admin/tokens") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (options.onCreateToken) return options.onCreateToken(body);
      return jsonResponse({
        tokenId: "tok-1",
        accountId: "admin",
        name: body.name,
        prefix: "bsql_a_abcd",
        token: "bsql_a_secret",
      });
    }
    if (method === "POST" && url === "/api/v1/webhooks") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (options.onCreateWebhook) return options.onCreateWebhook(body);
      return jsonResponse({
        id: "wh-1",
        name: body.name,
        url: body.url,
        events: body.events,
        enabled: true,
        createdBy: "admin",
        createdAt: "2026-12-18T00:00:00Z",
        updatedAt: "2026-12-18T00:00:00Z",
      });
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

function rowFor(text: string): HTMLElement {
  const row = screen.getByText(text).closest("tr");
  if (!row) throw new Error(`No table row holds ${text}`);
  return row;
}

describe("IAMView", () => {
  it("renders the users table and keeps account forms off the page until asked for", async () => {
    stubFetch(baseHandler({ initialAccounts: [admin, engineer] }));
    renderIAM(["iam:manage"]);

    expect(await screen.findByRole("heading", { name: "Users & roles" })).toBeInTheDocument();
    expect(await screen.findByText("Engineer One")).toBeInTheDocument();
    expect(await screen.findByText("Users (2)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add user" })).toBeInTheDocument();
    // The old always-visible create form and token-prefix subtitle are gone.
    expect(screen.queryByLabelText("Display name")).not.toBeInTheDocument();
    expect(screen.queryByText(/bsql_a_/)).not.toBeInTheDocument();
  });

  it("does not load accounts without iam:manage", async () => {
    stubFetch(baseHandler());
    renderIAM([]);

    await screen.findByRole("heading", { name: "Users & roles" });
    const rolesTab = await screen.findByRole("tab", { name: "Roles" });
    const usersTab = screen.getByRole("tab", { name: "Users" });
    // The IAM tab bar keeps its pre-TabButton padding (px-3 py-1) and its uncounted label.
    expect(usersTab.className).toBe(
      "rounded-md px-3 py-1 text-xs font-medium transition bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs",
    );
    expect(rolesTab.className).toBe(
      "rounded-md px-3 py-1 text-xs font-medium transition text-[var(--text-muted)] hover:text-[var(--text-primary)]",
    );
    expect(screen.queryByText("Platform Admin")).not.toBeInTheDocument();
  });

  it("creates an account from the Add user sheet", async () => {
    let payload: Record<string, unknown> | undefined;
    stubFetch(
      baseHandler({
        onCreateAccount: (body) => {
          payload = body;
          return jsonResponse({ ...admin, id: "eng-1", name: body.name, roles: body.roles });
        },
      })
    );
    const user = userEvent.setup();
    renderIAM(["iam:manage"]);

    await screen.findByText("Platform Admin");
    await user.click(screen.getByRole("button", { name: "Add user" }));
    const dialog = await screen.findByRole("dialog", { name: "Add user" });

    await user.type(within(dialog).getByLabelText("Display name"), "Engineer One");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved account eng-1")).toBeInTheDocument();
    expect(payload).toMatchObject({ name: "Engineer One", roles: ["author"], kind: "human" });
    expect(payload).not.toHaveProperty("id");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add user" })).not.toBeInTheDocument();
    });
  });

  it("edits an existing account from its row with the fields filled in", async () => {
    let payload: Record<string, unknown> | undefined;
    stubFetch(
      baseHandler({
        initialAccounts: [admin, engineer],
        onCreateAccount: (body) => {
          payload = body;
          return jsonResponse({ ...engineer, name: String(body.name) });
        },
      })
    );
    const user = userEvent.setup();
    renderIAM(["iam:manage"]);

    await screen.findByText("Engineer One");
    await user.click(within(rowFor("eng-1")).getByRole("button", { name: "Edit" }));

    const dialog = await screen.findByRole("dialog", { name: "Edit user" });
    const idInput = within(dialog).getByLabelText("Account ID");
    expect(idInput).toHaveValue("eng-1");
    expect(idInput).toHaveAttribute("readonly");
    const nameInput = within(dialog).getByLabelText("Display name");
    expect(nameInput).toHaveValue("Engineer One");
    await user.clear(nameInput);
    await user.type(nameInput, "Engineer Updated");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved account eng-1")).toBeInTheDocument();
    expect(payload).toMatchObject({
      id: "eng-1",
      name: "Engineer Updated",
      roles: ["author"],
      team: "platform",
      department: "engineering",
      region: "cn-east",
    });
    expect(payload).not.toHaveProperty("password");
  });

  it("asks for confirmation before disabling an account", async () => {
    stubFetch(baseHandler({ initialAccounts: [admin, engineer] }));
    const user = userEvent.setup();
    renderIAM(["iam:manage"]);

    await screen.findByText("Engineer One");
    // You cannot disable your own account.
    expect(within(rowFor("Platform Admin")).getByRole("button", { name: "Disable" })).toBeDisabled();
    const disableBtn = within(rowFor("eng-1")).getByRole("button", { name: "Disable" });
    expect(disableBtn).toBeEnabled();

    await user.click(disableBtn);
    const dialog = await screen.findByRole("dialog", { name: "Disable Engineer One?" });
    expect(within(dialog).getByText("They will lose access until you enable the account again.")).toBeInTheDocument();

    // Cancelling leaves the account alone.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Disable Engineer One?" })).not.toBeInTheDocument();
    });
    expect(screen.queryByText("Disabled")).not.toBeInTheDocument();

    await user.click(within(rowFor("eng-1")).getByRole("button", { name: "Disable" }));
    const confirm = await screen.findByRole("dialog", { name: "Disable Engineer One?" });
    await user.click(within(confirm).getByRole("button", { name: "Disable" }));

    expect(await screen.findByText("Disabled")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Disable Engineer One?" })).not.toBeInTheDocument();
    });
  });

  it("issues a personal author token from the tokens sheet", async () => {
    let tokenBody: Record<string, unknown> | undefined;
    stubFetch(
      baseHandler({
        onCreateToken: (body) => {
          tokenBody = body;
          return jsonResponse({
            tokenId: "tok-1",
            accountId: "admin",
            name: body.name,
            prefix: "bsql_a_abcd",
            token: "bsql_a_secret",
          });
        },
      })
    );
    const user = userEvent.setup();
    renderIAM(["iam:manage"]);

    await screen.findByText("Platform Admin");
    await user.click(within(rowFor("Platform Admin")).getByRole("button", { name: "Tokens" }));

    const dialog = await screen.findByRole("dialog", { name: "Tokens · admin" });
    await user.click(within(dialog).getByRole("button", { name: "Issue token" }));

    expect(await within(dialog).findByText("bsql_a_secret")).toBeInTheDocument();
    expect(within(dialog).getByText("Copy this token now. It won't be shown again.")).toBeInTheDocument();
    expect(tokenBody).toEqual({ name: "cli-workstation", expiresInDays: 90 });
  });

  it("opens role and webhook forms on demand and saves a webhook", async () => {
    let webhookBody: Record<string, unknown> | undefined;
    stubFetch(
      baseHandler({
        onCreateWebhook: (body) => {
          webhookBody = body;
          return jsonResponse({
            id: "wh-1",
            name: body.name,
            url: body.url,
            events: body.events,
            enabled: true,
            createdBy: "admin",
            createdAt: "2026-12-18T00:00:00Z",
            updatedAt: "2026-12-18T00:00:00Z",
          });
        },
      })
    );
    const user = userEvent.setup();
    renderIAM(["iam:manage"]);

    await screen.findByText("Platform Admin");
    await user.click(screen.getByRole("tab", { name: "Roles" }));
    expect(await screen.findByText("Role permissions")).toBeInTheDocument();
    expect(screen.queryByLabelText("Role ID")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New role" }));
    const roleDialog = await screen.findByRole("dialog", { name: "New role" });
    expect(within(roleDialog).getByLabelText("Role ID")).toBeInTheDocument();
    await user.click(within(roleDialog).getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByRole("tab", { name: "Webhooks" }));
    expect(await screen.findByText("Outbound webhooks")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add webhook" }));
    const sheet = await screen.findByRole("dialog", { name: "Add webhook" });
    await user.type(within(sheet).getByLabelText("Name"), "On-call");
    await user.type(within(sheet).getByLabelText("Endpoint URL"), "https://hooks.example.com/governance");
    await user.click(within(sheet).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved webhook wh-1")).toBeInTheDocument();
    expect(webhookBody).toMatchObject({
      name: "On-call",
      url: "https://hooks.example.com/governance",
      events: ["release.activated", "candidate.proposed"],
      enabled: true,
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add webhook" })).not.toBeInTheDocument();
    });
  });
});
