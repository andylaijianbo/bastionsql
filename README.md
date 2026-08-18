# DataAPI Studio

Governed SQL API workbench. A Workspace on disk is the source of truth. The Studio Kernel applies validation, Edit Lock, review, and publish. People use the workbench. Agents edit Definition Files and run `dataapi`.

## Launch the workbench

Only supported human launch:

```
npm install
npx dataapi serve
```

or `npm run serve`. Open http://127.0.0.1:4173.

Opening `index.html` via `file://` is unsupported.

## CLI lifecycle and Edit Lock

Default Workspace is the current directory. Actor comes from `studio.yaml`, or `--actor` / `DATAAPI_ACTOR`.

| Command | Edit Lock |
|---|---|
| `dataapi api list` | No |
| `dataapi api show <id>` | No |
| `dataapi api init` | Creates and holds |
| `dataapi api save <id>` | Required |
| `dataapi api validate <id>` | No (holder updates `head.json`) |
| `dataapi api debug <id>` | No |
| `dataapi api diff <id>` | No |
| `dataapi api submit <id>` | Required |
| `dataapi api approve <id>` | No |
| `dataapi api request-changes <id>` | No |
| `dataapi api schedule <id>` | Required |
| `dataapi api publish <id>` | Required |
| `dataapi api rollback <id>` | Required |
| `dataapi lock acquire <id>` | Acquire / renew for this actor |
| `dataapi lock renew <id>` | Holder only |
| `dataapi lock release <id>` | Holder only |
| `dataapi lock break <id>` | Break (audited, not the daily path) |
| `dataapi lock status <id>` | No |
| `dataapi gov packages` | No (read-only) |
| `dataapi gov policies` | No (read-only) |
| `dataapi gov errors` | No (read-only) |

Authoring writes and author-side lifecycle (`save`, `submit`, `schedule`, `publish`, `rollback`) require the caller's Edit Lock. Reviewer `approve` / `request-changes` and Debug Run do not. Keep the lock until the whole authoring-and-publish session ends. Governance catalogs are read-only.

## Agent skills

External agents load these from `skills/`:

- `skills/author-sql-api/SKILL.md` — create or change a SQL API
- `skills/debug-run/SKILL.md` — Debug Run and field permissions
- `skills/publish-review/SKILL.md` — submit, approve, publish, rollback
