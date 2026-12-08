## Summary

<!-- Describe what this PR changes and why. Reference any related issue or ADR (`docs/adr/XXXX-*.md`). -->

## Scope & Architecture Checklist

- [ ] Go changes keep `CGO_ENABLED=0` static build compatibility and zero unplanned additions to `go.mod` / `go.sum`.
- [ ] Security boundaries preserved: Control/Data Plane token isolation (`bsql_a_*` vs `bsql_c_*`), least-privilege field intersection, read-only AST firewall (`sql-read`), SSRF DNS pinning (`NetGuard`), and OBO anti-spoofing.
- [ ] Human governance authority preserved (`approve` / `activate` / `rollback` remain excluded from `/mcp-author`).
- [ ] Frontend (`web/src/`) changes pass `npm --prefix web test && npm --prefix web run typecheck && npm --prefix web run build` cleanly with zero sourcemaps and bilingual EN/ZH parity.
- [ ] Relevant documentation or OpenAPI spec updated (`README.md`, `docs/architecture.md`, `api/openapi/control-v1.yaml`, `CHANGELOG.md`).

## Verification

<!-- Paste exact commands run and observed pass counts: -->
- [ ] `gofmt -l internal cmd` prints nothing
- [ ] `go vet ./...`
- [ ] `CGO_ENABLED=0 go test -p 2 -count=1 ./...`
- [ ] `npm --prefix web test`
- [ ] `npm --prefix web run typecheck && npm --prefix web run build`
- [ ] `node tests/e2e-go/workbench.spec.mjs` (if UI/Control Plane touched)
