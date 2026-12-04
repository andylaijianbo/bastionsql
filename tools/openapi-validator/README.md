# Isolated OpenAPI validator

This directory holds a real OpenAPI validator used only by the catalog tests.
It is intentionally separate from the project's own `package.json`; the catalog
module itself has no runtime dependency.

- Package: `@seriousme/openapi-schema-validator`
- Exact version: `2.11.0`
- Install: `node tools/openapi-validator/install.js` (uses the committed
  lockfile via `npm ci`, so the installed version is the audited version)
- API used by tests: `new Validator({ version: 3.1 }).validate(document)`
  returns `{ valid: boolean, errors?: array }`.

`node_modules` here is a local tool install and is not part of the project
dependency graph. If it is missing, `tests/server/catalog-validator.test.js`
fails with the install command instead of skipping, so a real validator always
has to be present for the catalog deliverable to pass.

The package validates against the official OpenAPI schemas and rejects
documents that do not conform (for example a missing `info.version`), which the
test suite checks explicitly so the validator cannot silently pass everything.

## CI

A clean checkout does not have this `node_modules`. The job that runs
`tests/server/catalog-validator.test.js` must first run:

```
node tools/openapi-validator/install.js
```

That single step is the only CI change the catalog package needs; it installs
only the tool subproject and leaves the root dependency graph untouched.
