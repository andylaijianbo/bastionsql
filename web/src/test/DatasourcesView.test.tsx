import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { DatasourceItem, SchemaIntrospection } from "../api/client";
import { PermissionProvider } from "../components/permissions";
import DatasourcesView from "../views/DatasourcesView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

const sqlite: DatasourceItem = {
  id: "demo-commerce",
  name: "Commerce Demo",
  dialect: "sqlite",
  environment: "prod",
  status: "ready",
};

const schema: SchemaIntrospection = {
  datasourceId: "demo-commerce",
  dialect: "sqlite",
  tables: [
    {
      schema: "main",
      name: "orders",
      columns: [
        { name: "id", dataType: "INTEGER", nullable: false, primaryKey: true },
        { name: "status", dataType: "TEXT", nullable: false, primaryKey: false },
      ],
    },
  ],
};

function renderDatasources(handler: FetchHandler) {
  const fetchMock = stubFetch(handler);
  renderWithQueryClient(
    <PermissionProvider permissions={["api:edit"]}>
      <DatasourcesView onOpenDraft={() => undefined} />
    </PermissionProvider>
  );
  return fetchMock;
}

describe("DatasourcesView", () => {
  it("reports a connection test inline with pending feedback, then browses the schema", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderDatasources((url, init) => {
      const method = requestMethod(init);
      if (method === "GET" && url === "/api/v1/datasources") return jsonResponse({ items: [sqlite] });
      if (method === "POST" && url === "/api/v1/datasources/demo-commerce/test") {
        // Hold the response so the button's pending state is observable.
        return gate.then(() => jsonResponse({ ok: true, latencyMs: 7 })) as unknown as Response;
      }
      if (method === "GET" && url === "/api/v1/datasources/demo-commerce/schema") return jsonResponse(schema);
      return undefined;
    });
    const user = userEvent.setup();

    expect(await screen.findByRole("heading", { name: "Datasources" })).toBeInTheDocument();
    expect(await screen.findByText("Commerce Demo")).toBeInTheDocument();
    // Encryption is a given, not a per-card badge.
    expect(screen.queryByText(/AES-256-GCM/)).not.toBeInTheDocument();
    // The schema explorer waits with one short line until a datasource is browsed.
    expect(screen.getByText("Pick a datasource to browse its schema.")).toBeInTheDocument();

    const testBtn = screen.getByRole("button", { name: "Test connection" });
    await user.click(testBtn);
    expect(testBtn).toBeDisabled();
    expect(testBtn).toHaveAttribute("aria-busy", "true");

    release();
    expect(await screen.findByText("OK (7 ms)")).toBeInTheDocument();
    await waitFor(() => expect(testBtn).toBeEnabled());
    expect(testBtn).not.toHaveAttribute("aria-busy");

    await user.click(screen.getByRole("button", { name: "Browse schema" }));
    expect(await screen.findByText("main.orders")).toBeInTheDocument();
    expect(screen.getByText("2 columns")).toBeInTheDocument();
  });

  it("adds a datasource from the Add datasource sheet", async () => {
    let items: DatasourceItem[] = [];
    let payload: Record<string, unknown> | undefined;
    renderDatasources((url, init) => {
      const method = requestMethod(init);
      if (method === "GET" && url === "/api/v1/datasources") return jsonResponse({ items });
      if (method === "POST" && url === "/api/v1/datasources") {
        payload = JSON.parse(String(init.body)) as Record<string, unknown>;
        const created: DatasourceItem = {
          id: "commerce-prod",
          name: String(payload.name),
          dialect: String(payload.dialect),
          environment: String(payload.environment),
          status: "ready",
        };
        items = [created];
        return jsonResponse(created);
      }
      return undefined;
    });
    const user = userEvent.setup();

    await screen.findByText("No datasources yet.");
    await user.click(screen.getByRole("button", { name: "Add datasource" }));
    const dialog = await screen.findByRole("dialog", { name: "Add datasource" });

    await user.type(within(dialog).getByLabelText("Name"), "Commerce Prod");
    await user.type(within(dialog).getByLabelText("Connection"), "postgres://user:pass@localhost:5432/commerce");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Datasource added.")).toBeInTheDocument();
    expect(payload).toEqual({
      name: "Commerce Prod",
      dialect: "postgres",
      dsn: "postgres://user:pass@localhost:5432/commerce",
      environment: "prod",
    });
    expect(await screen.findByText("Commerce Prod")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Add datasource" })).not.toBeInTheDocument();
    });
  });

  it("keeps a failed registration error inside the sheet", async () => {
    renderDatasources((url, init) => {
      const method = requestMethod(init);
      if (method === "GET" && url === "/api/v1/datasources") return jsonResponse({ items: [] });
      if (method === "POST" && url === "/api/v1/datasources") {
        return jsonResponse({ error: { code: "INVALID_DATASOURCE", message: "Connection refused" } }, 400);
      }
      return undefined;
    });
    const user = userEvent.setup();

    await screen.findByText("No datasources yet.");
    await user.click(screen.getByRole("button", { name: "Add datasource" }));
    const dialog = await screen.findByRole("dialog", { name: "Add datasource" });
    await user.type(within(dialog).getByLabelText("Name"), "Broken");
    await user.type(within(dialog).getByLabelText("Connection"), "postgres://nowhere");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Connection refused");
    expect(screen.queryByRole("dialog", { name: "Add datasource" })).toBeInTheDocument();
  });
});
