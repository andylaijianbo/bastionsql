# Isolated Dockerfile parser

Parses `deploy/Dockerfile` into instructions for `tests/deploy/dockerfile.test.js`.
Separate from the project's own `package.json`: nothing the server runs needs a
Dockerfile parser.

- Package: `dockerfile-ast`
- Exact version: `0.7.1`
- Install: `node tools/dockerfile/install.js`
- Loaded by absolute path from the test, so the project's `node_modules` cannot
  stand in for it.

If it is missing the test fails with the install command instead of skipping.

## What it enables

The test asserts on the parsed instruction stream rather than on the file's
text: the base image is pinned, the dependency install precedes the source copy
and passes `--omit=dev --ignore-scripts`, exactly one non-root `USER` follows
the last `RUN`, the `ENTRYPOINT` is a command `src/cli/dataapi.js` really
dispatches, and the `HEALTHCHECK` probes the port the server actually listens
on. The last check found a real defect: the health check read
`process.env.DATAAPI_PORT`, a variable no code reads.

This is not `docker build`. There is no Docker engine in the authoring
environment; the `container` CI job builds the image and probes `/readyz`.

## CI

```
node tools/dockerfile/install.js
```
