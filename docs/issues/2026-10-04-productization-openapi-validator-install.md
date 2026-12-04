# OpenAPI validator install record (catalog foundation)

2026-10-04. Recorded for review-55 item 5. The catalog foundation does not add a
project dependency; the validator lives in the isolated tool directory
`tools/openapi-validator/`.

## Exact source and version

- Package: `@seriousme/openapi-schema-validator`
- Version: `2.11.0` (pinned exactly in `tools/openapi-validator/package.json`)
- Registry: the configured npm registry for this environment (install log shows
  the mirror used by the local npm configuration)
- Install command: `cd tools/openapi-validator && npm install --no-audit --no-fund`
- Result: 9 packages added, exit code 0

## Usage and observed failure behavior

```js
const { Validator } = require("@seriousme/openapi-schema-validator");
const validator = new Validator({ version: 3.1 });
const result = await validator.validate(document);
// valid 3.1 document  -> { valid: true }
// missing info.version -> { valid: false, errors: [{ instancePath: "/info", ... }] }
```

`tests/server/catalog-validator.test.js` asserts both directions: every
generated fixture document passes, and a deliberately corrupted document is
rejected. If the validator is not installed, the test fails with the install
command; the catalog module never substitutes a hand-written validator.

## Follow-up

If a project-level dependency is preferred later, the exact package/version
above is what the reviewer can authorize in a separate MD. Until then, no
project `package.json` or lockfile change is made by this package.

## Clean environment / CI

The tool subproject commits its own `package.json` and `package-lock.json`
(pinned to `2.11.0`) plus `tools/openapi-validator/install.js`, which runs
`npm ci` inside that directory only. A clean CI job must run exactly:

```
node tools/openapi-validator/install.js
```

before the catalog tests. Without it, `tests/server/catalog-validator.test.js`
fails with the install instruction rather than skipping, so a clean checkout
cannot silently pass without a real validator.
