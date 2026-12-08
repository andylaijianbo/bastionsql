import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { APIDefinitionPayload, APIListItem, DatasourceItem } from "../api/client";
import StudioView from "../views/StudioView";
import { jsonResponse, renderWithQueryClient, requestMethod, stubFetch, type FetchHandler } from "./helpers";

vi.mock("../components/SqlEditor", () => ({
  default: ({ value, onChange }: { value: string; onChange: (next: string) => void }) => (
    <textarea data-testid="sql-editor" value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));

const definition: APIDefinitionPayload = {
  api: {
    id: "demo-api",
    name: "Demo API",
    kind: "sql-read",
    method: "GET",
    path: "/demo",
    dataSource: "pg-main",
  },
  sql: "SELECT id, name FROM demo",
  params: [],
  fields: [{ name: "id", type: "INTEGER", permission: "Allowed" }],
};

const apiItem: APIListItem = {
  id: "demo-api",
  name: "Demo API",
  activeReleaseNo: 1,
  environment: "prod",
  definition,
};

const datasource: DatasourceItem = {
  id: "pg-main",
  name: "Primary PostgreSQL",
  dialect: "postgresql",
  environment: "prod",
  status: "active",
};

interface StudioRouteOverrides {
  saveDraft?: () => Response;
  debugRun?: () => Response;
}

function createStudioHandler(overrides: StudioRouteOverrides = {}): FetchHandler {
  return (url, init) => {
    const method = requestMethod(init);
    if (method === "GET" && url === "/api/v1/apis") {
      return jsonResponse({ items: [apiItem] });
    }
    if (method === "GET" && url === "/api/v1/datasources") {
      return jsonResponse({ items: [datasource] });
    }
    if (method === "GET" && url === "/api/v1/components") {
      return jsonResponse({ items: [] });
    }
    if (method === "GET" && url.startsWith("/api/v1/apis/demo-api")) {
      return jsonResponse({ api: apiItem, lock: null, releases: [], candidates: [] });
    }
    if (method === "POST" && url === "/api/v1/apis") {
      return overrides.saveDraft ? overrides.saveDraft() : jsonResponse({ api: apiItem });
    }
    if (method === "POST" && url === "/api/v1/apis/demo-api/debug-run") {
      return overrides.debugRun
        ? overrides.debugRun()
        : jsonResponse({ data: [{ id: 1, name: "Alice" }], meta: { rowCount: 1, traceId: "trace-abc" } });
    }
    return undefined;
  };
}

async function renderLoadedStudio() {
  renderWithQueryClient(<StudioView />);
  return screen.findByRole("button", { name: "Save Draft" });
}

describe("StudioView draft save flow", () => {
  it("posts the draft definition and shows a success banner", async () => {
    const fetchMock = stubFetch(createStudioHandler());
    const user = userEvent.setup();
    const saveBtn = await renderLoadedStudio();

    await user.click(saveBtn);

    expect(await screen.findByText("Save Draft: OK")).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(
      ([input, init]) => String(input) === "/api/v1/apis" && requestMethod(init ?? {}) === "POST"
    );
    expect(call).toBeDefined();
    const body = JSON.parse(String((call?.[1] as RequestInit).body)) as {
      id: string;
      definition: APIDefinitionPayload;
    };
    expect(body.id).toBe("demo-api");
    expect(body.definition.api.path).toBe("/demo");
    expect(body.definition.sql).toBe("SELECT id, name FROM demo");
  });
});

describe("StudioView debug run flow", () => {
  it("executes the draft and renders rows plus trace metadata", async () => {
    const fetchMock = stubFetch(createStudioHandler());
    const user = userEvent.setup();
    await renderLoadedStudio();

    await user.click(screen.getByRole("button", { name: "Debug Run" }));

    expect(await screen.findByText("Debug Execution Output")).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("rows=1 | trace=trace-abc")).toBeInTheDocument();

    const call = fetchMock.mock.calls.find(([input]) => String(input) === "/api/v1/apis/demo-api/debug-run");
    expect(call).toBeDefined();
    const body = JSON.parse(String((call?.[1] as RequestInit).body)) as {
      environment: string;
      params: Record<string, unknown>;
      definition: APIDefinitionPayload;
    };
    expect(body.environment).toBe("prod");
    expect(body.params).toEqual({});
    expect(body.definition.sql).toBe("SELECT id, name FROM demo");
  });

  it("switches the debug output to JSON view", async () => {
    stubFetch(createStudioHandler());
    const user = userEvent.setup();
    await renderLoadedStudio();

    await user.click(screen.getByRole("button", { name: "Debug Run" }));
    await screen.findByText("Debug Execution Output");
    await user.click(screen.getByRole("button", { name: "JSON" }));

    expect(screen.getByText(/"traceId": "trace-abc"/)).toBeInTheDocument();
  });

  it("disables debug runs while params JSON is invalid", async () => {
    stubFetch(createStudioHandler());
    const user = userEvent.setup();
    await renderLoadedStudio();

    const paramsInput = screen.getByPlaceholderText(/Optional JSON params/);
    await user.clear(paramsInput);
    await user.type(paramsInput, "not-json");

    expect(screen.getByText("Invalid JSON")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Debug Run" })).toBeDisabled();
  });
});

describe("StudioView contract panels", () => {
  it("renders extracted field, params, and orchestration panels", async () => {
    stubFetch(createStudioHandler());
    const user = userEvent.setup();
    await renderLoadedStudio();

    expect(screen.getByText("Field Visibility & Masking Matrix")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Parameters (0)" }));
    expect(screen.getByText("No parameters declared yet.")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Orchestration & Guardrails" }));
    expect(screen.getByText("OBO & Row-Level Isolation")).toBeInTheDocument();
    expect(screen.getByText("Execution Guardrails")).toBeInTheDocument();
  });
});

describe("StudioView error prompts", () => {
  it("renders the server error message in a danger banner when saving fails", async () => {
    stubFetch(
      createStudioHandler({
        saveDraft: () =>
          jsonResponse({ error: { code: "POLICY_REJECTED", message: "draft rejected by policy" } }, 422),
      })
    );
    const user = userEvent.setup();
    const saveBtn = await renderLoadedStudio();

    await user.click(saveBtn);

    const message = await screen.findByText("draft rejected by policy");
    expect(message).toBeInTheDocument();
    expect(message.closest("div")).toHaveClass("text-[var(--danger-fg)]");
    expect(screen.getByRole("button", { name: "Save Draft" })).toBeEnabled();
  });
});
