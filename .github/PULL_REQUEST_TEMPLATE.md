## Summary

<!-- Describe what this PR changes and why. Reference any related issue or ADR (`docs/adr/XXXX-*.md`). -->

## Scope & Architecture Checklist

- [ ] New or modified runtime modules in `src/` use strict erasable Node 22 TypeScript (`.ts`) cleanly checked by `npm run typecheck`.
- [ ] Security boundaries preserved: least-privilege field intersection, fail-closed `ACTIONS` authorization, read-only SQL checks (`sql-read`), SSRF checks (`http-upstream`), and AST/process sandboxing (`python-transform`).
- [ ] Human review authority preserved (`approve` / `activate` / `rollback` remain excluded from `/mcp-author`).
- [ ] Relevant documentation updated (`README.md`, `docs/architecture.md`, `CHANGELOG.md`, or ADRs).

## Verification

<!-- Paste exact commands run and observed pass counts (do not omit skipped or filtered tests): -->
- [ ] `npm run typecheck`
- [ ] `npm run check:policy-adr`
- [ ] `npm run test:unit`
- [ ] `npm run test:e2e`
- [ ] `npx playwright test` (if UI/Workbench/HTTP surfaces touched)
