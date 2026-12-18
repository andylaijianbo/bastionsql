import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import LoginView from "../components/LoginView";
import { jsonResponse, requestMethod, stubFetch } from "./helpers";

describe("LoginView", () => {
  it("shows only the sign-in form, without slogans or architecture copy", () => {
    render(<LoginView theme="dark" onToggleTheme={() => undefined} onSuccess={() => undefined} />);

    expect(screen.getByRole("heading", { level: 1, name: "BastionSQL" })).toBeInTheDocument();
    expect(screen.getByLabelText("Username")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toHaveAttribute("type", "submit");
    expect(
      screen.queryByText(/Zero-trust|Dual-Plane|Enterprise|Control Plane|AES-256|HMAC|ADR|Governance Gateway/i)
    ).not.toBeInTheDocument();
  });

  it("submits the entered credentials and reports the signed-in session", async () => {
    let body: Record<string, unknown> | undefined;
    stubFetch((url, init) => {
      if (requestMethod(init) === "POST" && url === "/auth/login") {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({
          authenticated: true,
          csrfToken: "csrf",
          account: { id: "admin", name: "Admin", kind: "human", roles: ["platform-admin"], status: "active" },
        });
      }
      return undefined;
    });
    const onSuccess = vi.fn();
    const user = userEvent.setup();
    render(<LoginView theme="dark" onToggleTheme={() => undefined} onSuccess={onSuccess} />);

    await user.type(screen.getByLabelText("Username"), "  admin ");
    await user.type(screen.getByLabelText("Password"), "secret");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ authenticated: true })));
    expect(body).toEqual({ username: "admin", password: "secret" });
  });

  it("shows a failed sign-in message", async () => {
    stubFetch((url, init) => {
      if (requestMethod(init) === "POST" && url === "/auth/login") {
        return jsonResponse({ error: { code: "INVALID_CREDENTIALS", message: "Invalid username or password" } }, 401);
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<LoginView theme="dark" onToggleTheme={() => undefined} onSuccess={() => undefined} />);

    await user.type(screen.getByLabelText("Username"), "admin");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid username or password");
  });
});
