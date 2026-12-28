# Contributing to BastionSQL

Thank you for contributing to BastionSQL! This guide covers our Go + React architecture boundaries, ADR-first governance workflow, verification commands, and pull request checklist.

## 1. Architecture Overview

BastionSQL compiles every API contract into a canonical **CapabilityIR** (`internal/contract/`) shared across HTTP consumption, OpenAPI 3.1, and MCP:

- **Control Plane (`--role=control` or `--role=all`)**: Serves `/api/v1/*`, `/auth/*`, `/mcp-author`, and the embedded React 19 Workbench (`web/`). Owns candidate lifecycle, ADR-0031 policy rules, Separation of Duties, edit locks, RBAC roles/accounts, datasource key-ring management, and outbound webhooks (`internal/governance/`, `internal/surface/httpcontrol/`, `internal/surface/mcpauthor/`).
- **Data Plane (`--role=data` or `--role=all`)**: Serves `/svc/*`, `/svc/_catalog`, `/svc/_openapi`, and Consumer MCP `/mcp` (`internal/surface/httpconsumer/`, `internal/surface/mcpconsumer/`). Routes execution through `ExecutionService` (`internal/engine/`), guardrails (`internal/engine/guardrails/`), rate limiting (`internal/engine/ratelimit/`), and NetGuard SSRF-pinned executors (`internal/engine/executor/`, `internal/engine/datasource/`).
- **Kernel, Snapshots & Store**: Pure-Go WASM PostgreSQL + TiDB MySQL SQL AST firewall (`internal/kernel/sqlast/`), bundle export/import (`internal/governance/bundle/`), parameter coercion (`internal/kernel/params/`), canonical hashing (`internal/kernel/hash/`), and dual-store persistence (`internal/store/sqlite/`, `internal/store/postgres/` sharing `internal/store/sqlstore/`).

For full architecture diagrams and module details, see [docs/architecture.md](docs/architecture.md).

## 2. Development Setup

### Prerequisites

- **Go `>= 1.27`** (`CGO_ENABLED=0` supported across Linux, macOS, and Windows)
- **Node.js `>= 22.0.0`** — only for the React 19 + TypeScript + Vite workbench in `web/` and the Playwright browser E2E in `tests/e2e-go/`

Install frontend dependencies and build embedded assets:

```bash
npm --prefix web ci
npm --prefix web run typecheck
npm --prefix web test
npm --prefix web run build
```

Run the interactive zero-config demo server:

```bash
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bastionsql ./cmd/bastionsql
./bastionsql demo --host 127.0.0.1 --port 4174
```

Or use `make web`, `make build`, `make demo`, `make test`, and `make bench`.

`make acceptance` runs the release acceptance flow end to end: clean frontend
install and production build, static Go build, start against an empty SQLite
database, then sign in with the one-time bootstrap administrator.

## 3. Coding & Security Conventions

- **Zero External CGO Dependencies**: Keep `CGO_ENABLED=0` building cleanly. The stripped `linux/amd64` binary is about 67 MiB and CI fails above 72 MiB (`.github/workflows/ci.yml`); keep `go.mod` / `go.sum` strictly minimal.
- **Plane & Credential Separation**: Never allow consumer credentials (`bsql_c_*`) on Control Plane endpoints, and never expose `approve`, `activate`, or `rollback` on `/mcp-author`.
- **Fail-Closed Auth & SSRF**: New control-plane routes must declare explicit RBAC permissions; all outbound connections (datasources, HTTP upstreams, webhooks, OIDC JWKS) must dial through `NetGuard`.
- **Bilingual Frontend Parity (`web/src/`)**: Keep EN translations free of CJK characters, avoid middle-dot (`·`) separators, ensure zero sourcemaps in `web/dist`, and keep initial entry JS chunk `< 300 kB`.

## 4. Verification Commands

| Check | Command | Scope |
|---|---|---|
| Go formatting | `gofmt -l internal cmd` (must print nothing) | Full Go workspace |
| Go static check | `CGO_ENABLED=0 go vet ./...` | Full Go workspace |
| Go unit & integration suite | `CGO_ENABLED=0 go test -p 2 -count=1 ./...` | All packages with tests |
| Race detector | `CGO_ENABLED=1 go test -race -count=1 ./...` | Concurrency & race checks |
| Hot-path benchmarks | `make bench` | Data plane, SQL AST, guardrails, crypto |
| Frontend unit tests | `npm --prefix web test` | Vitest + Testing Library |
| Frontend check & build | `npm --prefix web run typecheck && npm --prefix web run build` | TypeScript + Vite production bundle |
| Load / soak (optional) | `make load` (needs k6 and a running demo) | `/svc/*` and `/mcp` latency & error rate |
| Full browser E2E | `make e2e` | Playwright workflow against a fresh demo server |

## 5. Pull Request Checklist

- [ ] `gofmt -l internal cmd` prints nothing, and `go vet ./...` plus
      `go test -p 2 -count=1 ./...` pass with zero failures.
- [ ] `git diff go.mod go.sum` is unchanged unless explicitly discussed.
- [ ] `npm --prefix web test` passes, and `npm --prefix web run typecheck && npm --prefix web run build` succeeds with zero `.map` files.
- [ ] OpenAPI spec ([api/openapi/control-v1.yaml](api/openapi/control-v1.yaml)) and docs (`README.md`, `CHANGELOG.md`) match any API or CLI changes.
