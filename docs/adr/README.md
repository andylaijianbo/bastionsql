# Architecture Decision Records

Each ADR records one decision and the context that produced it. ADRs are never
rewritten after acceptance; a later ADR supersedes an earlier one.

ADRs 0001–0038 were written while the platform was being productized. The
decision rationale still applies, but some records name code paths from the
pre-Go prototype that no longer exists in this repository. The Go
implementation under `internal/` is authoritative:

- Control plane: `internal/surface/httpcontrol/`, `internal/governance/`
- Data plane: `internal/surface/httpconsumer/`, `internal/surface/mcpconsumer/`
- Engine and guardrails: `internal/engine/`
- Store: `internal/store/`
- Workbench: `web/`

Records that describe the retired Node runtime — ADR-0014 (Node Studio
Kernel), ADR-0025 (`node:sqlite`), ADR-0028 (npm packages), and ADR-0036
(`npm ci` tooling) — are historical. Their product decisions carry over, but
the current implementation uses Go: `modernc.org/sqlite` or pgx for storage,
the in-binary governance service for enforcement, and the embedded workbench
bundle instead of npm-installed tooling.


ADR-0031 (versioned approval policy) is embedded in the binary and drives the
default policy; keep it in sync with `config/approval-policy.yaml`.
