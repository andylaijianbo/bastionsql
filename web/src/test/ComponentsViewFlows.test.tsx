import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it } from "vitest";
import type { ComponentRecord } from "../api/client";
import ComponentsView from "../views/ComponentsView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

// jsdom has no modal dialog methods; mirror the open attribute so Sheet and ConfirmDialog behave.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

const maskComponent: ComponentRecord = {
  id: "comp_mask",
  kind: "mask_profile",
  name: "PII mask",
  description: "Masks email and phone",
  spec: { fields: [{ name: "email", type: "TEXT", permission: "Masked", mask: "email" }] },
  createdBy: "alice",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function createComponentsHandler(overrides: { onDelete?: () => void } = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/components") {
      return jsonResponse({ items: [maskComponent] });
    }
    if (method === "POST" && url === "/api/v1/components") {
      const body = JSON.parse(String(init.body)) as { id?: string; kind: ComponentRecord["kind"]; name: string };
      return jsonResponse({
        id: body.id || "comp_new",
        kind: body.kind,
        name: body.name,
        spec: {},
        createdBy: "alice",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      } satisfies ComponentRecord);
    }
    if (method === "DELETE" && url === "/api/v1/components/comp_mask") {
      overrides.onDelete?.();
      return jsonResponse({ deleted: true, id: "comp_mask" });
    }
    return undefined;
  };
}

describe("ComponentsView", () => {
  it("opens the create form in a sheet only when asked and saves the component", async () => {
    const fetchMock = stubFetch(createComponentsHandler());
    const user = userEvent.setup();
    renderWithQueryClient(<ComponentsView />);

    expect(await screen.findByTitle("comp_mask")).toBeInTheDocument();
    expect(screen.getByText("Masks email and phone")).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New component" }));
    await user.type(screen.getByLabelText("Name"), "Email mask");
    await user.click(screen.getByRole("button", { name: "Save component" }));

    expect(await screen.findByText("Saved comp_new")).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    const call = fetchMock.mock.calls.find(
      ([input, init]) => String(input) === "/api/v1/components" && requestMethod(init ?? {}) === "POST"
    );
    expect(call).toBeDefined();
    const body = JSON.parse(String((call?.[1] as RequestInit).body)) as { kind: string; name: string };
    expect(body.name).toBe("Email mask");
    expect(body.kind).toBe("param_schema");
  });

  it("asks for confirmation before deleting a component", async () => {
    let deletes = 0;
    stubFetch(createComponentsHandler({ onDelete: () => { deletes += 1; } }));
    const user = userEvent.setup();
    renderWithQueryClient(<ComponentsView />);

    await screen.findByTitle("comp_mask");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete PII mask?" });
    expect(deletes).toBe(0);

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deletes).toBe(0);

    await user.click(screen.getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete PII mask?" });
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted comp_mask")).toBeInTheDocument();
    expect(deletes).toBe(1);
  });
});
