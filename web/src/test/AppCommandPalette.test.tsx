import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { SessionPayload } from "../api/client";
import { jsonResponse, requestMethod, stubFetch } from "./helpers";
import { renderAppAt } from "./routerHelpers";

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
    const method = requestMethod(init);
    if (method !== "GET") {
      return undefined;
    }
    if (url === "/auth/session") {
      return jsonResponse(session);
    }
    if (
      url === "/api/v1/system/info" ||
      url === "/api/v1/candidates" ||
      url === "/api/v1/consumers" ||
      url === "/api/v1/apis" ||
      url === "/api/v1/apis?published=true&view=catalog&env=prod" ||
      url === "/api/v1/access-requests?state=PENDING" ||
      url === "/api/v1/invocations?limit=100"
    ) {
      return jsonResponse({ items: [] });
    }
    if (url === "/api/v1/audit") {
      return jsonResponse({ verified: true, count: 0, items: [] });
    }
    return undefined;
  });
}

const focusableSelector =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

describe("command palette keyboard behavior", () => {
  it("traps Tab focus in the dialog and closes on Escape with focus restored to the trigger", async () => {
    mockShellApi();
    const user = userEvent.setup();
    renderAppAt("/");

    const trigger = await screen.findByRole(
      "button",
      { name: "Command Palette" },
      { timeout: 5000 }
    );
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Command Palette" });
    const input = within(dialog).getByPlaceholderText("Jump to view, API, or action...");
    expect(input).toHaveFocus();

    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector));
    expect(focusables.length).toBeGreaterThan(2);

    await user.tab({ shift: true });
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    await user.tab();
    expect(document.activeElement).toBe(focusables[0]);

    for (let i = 0; i < focusables.length + 1; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

it("cancels pending access queries before signing out", async () => {
  let pending: AbortSignal | null | undefined;
  let cancelledAtLogout = false;
  let finish!: (body: string) => void;
  const body = new Promise<string>((resolve) => { finish = resolve; });
  stubFetch((url, init) => {
    if (url === "/auth/session") return jsonResponse(session);
    if (url === "/api/v1/access-requests?state=PENDING") {
      pending = init.signal;
      const response = jsonResponse({});
      response.text = () => body;
      return response;
    }
    if (url === "/auth/logout") cancelledAtLogout = pending?.aborted === true;
    return jsonResponse({ items: [] });
  });
  const user = userEvent.setup();
  renderAppAt("/");
  try {
    const triggers = await screen.findAllByRole("button", { name: "Administrator" });
    await user.click(triggers[0]);
    const signOut = await screen.findByRole("menuitem", { name: "Sign out" });
    await user.click(signOut);
    await screen.findByRole("button", { name: "Sign in" });
    expect(cancelledAtLogout).toBe(true);
  } finally {
    finish(JSON.stringify({ items: [] }));
  }
});
