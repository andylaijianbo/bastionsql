import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { api, type APIDefinitionPayload, type APIListItem, type DatasourceItem } from "../api/client";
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
  it("retries the edited draft and preserves further edits made while that retry is saving", async () => {
    stubFetch(createStudioHandler());
    let committed = definition;
    vi.spyOn(api, "getAPI").mockImplementation(async () => ({
      api: { ...apiItem, draftDefinition: committed }, lock: null, releases: [], candidates: [],
    }));
    let finishRetry!: () => void;
    const save = vi.spyOn(api, "saveDraft")
      .mockRejectedValueOnce(new Error("Connection interrupted"))
      .mockImplementationOnce((_id, draft) => new Promise((resolve) => {
        finishRetry = () => {
          committed = draft;
          resolve({ api: { ...apiItem, draftDefinition: draft } });
        };
      }))
      .mockImplementation(async (_id, draft) => {
        committed = draft;
        return { api: { ...apiItem, draftDefinition: draft } };
      });
    const user = userEvent.setup();
    await renderLoadedStudio();
    const sql = await screen.findByTestId("sql-editor");
    await user.clear(sql);
    await user.type(sql, "SELECT 1");
    await user.keyboard("{Control>}s{/Control}");
    await screen.findByText("Connection interrupted");
    expect(sql).toHaveValue("SELECT 1");
    await user.type(sql, " AS id");
    await user.click(screen.getByRole("button", { name: "Retry save" }));
    await screen.findByText("Saving draft…");
    await user.type(sql, ", 2 AS quantity");
    await user.keyboard("{Control>}s{/Control}");
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => { finishRetry(); });
    await screen.findByText("Earlier edits saved. Your latest edits are still in this draft.");
    expect(committed.sql).toBe("SELECT 1 AS id");
    expect(sql).toHaveValue("SELECT 1 AS id, 2 AS quantity");
    await user.keyboard("{Control>}s{/Control}");
    await screen.findByText("Draft saved");
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(save.mock.calls.map(([, draft]) => draft.sql)).toEqual([
      "SELECT 1", "SELECT 1 AS id", "SELECT 1 AS id, 2 AS quantity",
    ]);
  });

  it("posts the draft definition and shows a success banner", async () => {
    const fetchMock = stubFetch(createStudioHandler());
    const user = userEvent.setup();
    const saveBtn = await renderLoadedStudio();

    await user.click(saveBtn);

    expect(await screen.findByText("Draft saved")).toBeInTheDocument();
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

    expect(await screen.findByText("Debug result")).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("1 row")).toBeInTheDocument();
    expect(screen.getByText("Trace · trace-abc")).toBeInTheDocument();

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
    await screen.findByText("Debug result");
    await user.click(screen.getByRole("tab", { name: "JSON" }));

    expect(screen.getByText(/"traceId": "trace-abc"/)).toBeInTheDocument();
  });

  it("disables debug runs while params JSON is invalid", async () => {
    stubFetch(createStudioHandler());
    const user = userEvent.setup();
    await renderLoadedStudio();

    const paramsInput = screen.getByPlaceholderText(/JSON params/);
    await user.clear(paramsInput);
    await user.type(paramsInput, "not-json");

    expect(screen.getByText("Invalid JSON")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Debug Run" })).toBeDisabled();
  });
});

describe("StudioView contract panels", () => {
  it("undoes a removal with its masking rule and keeps fields added in the meantime", async () => {
    stubFetch(createStudioHandler());
    const user = userEvent.setup();
    await renderLoadedStudio();
    await user.selectOptions(screen.getByLabelText(/id Field permission/i), "Masked");
    await user.selectOptions(screen.getByLabelText(/id Mask rule/i), "email");
    const remove = { name: "Remove: id" };
    await user.click(screen.getByRole("button", remove));
    await screen.findByText("Removed field id from this draft.");
    const newField = screen.getByRole("textbox", { name: "New field name" });
    await user.type(newField, "quantity{Enter}");
    await user.keyboard("{Control>}z{/Control}");
    expect(screen.queryByRole("button", remove)).not.toBeInTheDocument();
    screen.getByRole("button", { name: "Undo" }).focus();
    await user.keyboard("{Control>}z{/Control}");
    expect(screen.getByLabelText(/id Mask rule/i)).toHaveValue("email");
    expect(screen.getByRole("button", { name: "Remove: quantity" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("offers only applicable components in each panel and resets the picker after applying", async () => {
    const fallback = createStudioHandler();
    const items = [
      { id: "mask", kind: "mask_profile", name: "Private", spec: { fields: [] } },
      { id: "params", kind: "param_schema", name: "Paging", spec: { params: [{ name: "page", type: "INTEGER" }] } },
      { id: "scope", kind: "row_scope", name: "Sales", spec: {} },
      { id: "limits", kind: "guardrail_profile", name: "Fast", spec: {} },
    ];
    stubFetch((url, init) => url === "/api/v1/components" ? jsonResponse({ items }) : fallback(url, init));
    const picker = (label: string, id: string) => {
      const select = screen.getByLabelText(label) as HTMLSelectElement;
      expect(Array.from(select.options, (option) => option.value)).toEqual(["", id]);
      return select;
    };
    const user = userEvent.setup();
    await renderLoadedStudio();

    expect(screen.getByText("Fields & masking")).toBeInTheDocument();
    picker("Apply mask profile…", "mask");

    await user.click(screen.getByRole("tab", { name: "Parameters (0)" }));
    expect(screen.getByText("Parameters")).toBeInTheDocument();
    expect(screen.getByText("No parameters yet.")).toBeInTheDocument();
    const params = picker("Apply param schema…", "params");
    await user.selectOptions(params, "params");
    expect(params).toHaveValue("");
    expect(screen.getByRole("tab", { name: "Parameters (1)" })).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Settings" }));
    picker("Apply row scope…", "scope");
    picker("Apply guardrails…", "limits");
    expect(screen.getByText("Row-level isolation")).toBeInTheDocument();
    expect(screen.getByText("Limits")).toBeInTheDocument();
  });
});

describe("StudioView toolbar", () => {
  it("makes Save Draft the only primary action while there are unsaved edits", async () => {
    stubFetch(createStudioHandler());
    const user = userEvent.setup();
    await renderLoadedStudio();

    expect(screen.getByRole("button", { name: "Propose Candidate" })).toHaveClass("bg-[var(--accent)]");
    expect(screen.getByRole("button", { name: "Save Draft" })).not.toHaveClass("bg-[var(--accent)]");
    expect(screen.getByRole("button", { name: "Start editing" })).toBeInTheDocument();

    await user.type(screen.getByTestId("sql-editor"), " ");
    expect(screen.getByRole("button", { name: "Save Draft" })).toHaveClass("bg-[var(--accent)]");
    expect(screen.getByRole("button", { name: "Propose Candidate" })).not.toHaveClass("bg-[var(--accent)]");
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
