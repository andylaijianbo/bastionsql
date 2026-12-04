# ADR-0036: Consumer-Scoped OpenAPI Catalog

## Context

Review 08 and review 55 require a catalog that turns the real published
definition, the caller's active bindings, and the environment into an OpenAPI
document that only shows what that consumer may call and see. The document must
match the runtime ExecutionService contract, must not invent paths or
parameters, and must be verifiable with a real OpenAPI validator. It must not be
exposed before the HTTP integration and the full G4 environment model are
ready.

The independent module `src/server/catalog/**` prepares this. It is a pure
builder over an injected, trusted repository interface; it is not registered in
HTTP, does not authenticate requests, and does not execute any example.

## Decision

1. **The target is OpenAPI 3.1.0.** The version is fixed, and the toolchain
   validates generated documents against the official schema with
   `@seriousme/openapi-schema-validator@2.11.0` in the isolated
   `tools/openapi-validator` directory.

2. **The repository interface is targeted and read-only.** The service requires
   `getConsumer`, `getCredential`, `listBindings`, `getApi`, and
   `getActiveRelease`, and accepts an optional trusted `resolveBinding`. It never
   lists every API or scans the store. One flow budget per call covers all reads
   and processing with a single deadline, and the read count, binding rows, API
   count, parameter count, field count, and output bytes are all bounded. There
   is no `requireActiveCredential=false` switch: the catalog is never an
   unauthenticated public directory. Input budgets are enforced before use:
   binding allowlists, definition depth, node count, total bytes, and array
   lengths are checked and fail closed instead of iterating an oversized list.

3. **Visibility uses the runtime binding, never a union.** A consumer sees an
   API only when it has a currently usable binding in the requested environment
   and that API has an active release. The catalog uses the same binding the
   runtime would select: the first matching binding in the repository's list
   order, or the injected trusted `resolveBinding`. Multiple bindings are never
   unioned. Fields are the service exposure (release fields whose permission is
   not `Denied`) intersected with that binding's allowlist, so an empty or
   missing `allowedFields` grants **no** fields and is never a wildcard.
   `Denied` field names never appear in the document, examples, catalog entries,
   or descriptions. Unauthorized APIs look exactly like unknown APIs so the
   catalog cannot be used to probe for assets. A `resolveBinding` result is only
   honoured when it matches the full request identity (consumer, environment,
   and the requested `apiId`); a binding for another API never grants access.

4. **The specific authenticated credential is verified, and authorization is
   re-checked after the awaits.** The caller passes the authenticated `consumer`
   and the specific `credential`; the service re-reads that credential by id and
   checks that it belongs to the consumer and is active, unrevoked, and
   unexpired. A different active credential for the same consumer does not
   satisfy the request. After the document has been built, the consumer, the
   credential, and the selected bindings are read again and compared, so a slow
   build cannot keep a snapshot that was revoked mid-flight. A binding record
   with a mismatched `consumerId`, wrong environment, disabled status,
   revocation, or expiry is ignored, and a malformed or accessor-bearing record
   is skipped without executing it. After the last await the catalog re-reads
   the bindings, consumer, and credential, then performs only synchronous checks
   with the post-await logical time: credential revocation/expiry, binding
   revocation/expiry, and the selected allowlist are all validated against that
   time. A credential or binding that expires during the final read is therefore
   rejected, and the loop is bounded because no async read happens after the
   final snapshot.

5. **The document mirrors the runtime, not an idealised API.** Methods, paths,
   path/query/body parameter locations, required flags, limits, and the
   `{ data, meta: { rowCount, truncated, omittedFields, freshness, traceId } }`
   success shape come from the active definition and the ExecutionService
   contract. Declared parameter sources that disagree with the runtime location
   fail generation instead of producing a misleading document. No SQL, data
   source name, connection setting, or credential is ever emitted. Parameter
   schemas require a known declared type and validated constraints; an unknown
   type or an invalid constraint fails generation rather than being silently
   dropped. The advertised limits are the enforced values (the definition limit
   clamped by the injected server limits), not the raw definition value. The
   error `details` field is described as any shape, matching the shared error
   envelope. The whole definition is taken as a bounded, descriptor-safe
   snapshot before it is used, so an accessor at any depth, including an array
   index, is refused without being executed and without echoing the value.

6. **HTTP examples use environment placeholders only.** Examples use
   `$DAPI_BASE_URL`, `$DAPI_CONSUMER_TOKEN`, `$DAPI_PATH_*`, `$DAPI_QUERY_*`, and
   `$DAPI_BODY_JSON`; both `{name}` and the runtime `:name` path syntax are
   emitted as the OpenAPI `{name}` form with a matching `$DAPI_PATH_*`
   placeholder, HEAD uses `curl -I`, and a note asks the caller to URL-encode
   every placeholder value. No real credential, token, or invented parameter
   value is embedded, and each operation is marked
   `x-dataapi-example-execution: pending-service-integration`. Actually running
   an example belongs to the service-integration review.

7. **Configuration is validated and copied.** `info` and `servers` come from
   validated configuration only: server URLs must be absolute http/https with no
   userinfo, query, or fragment, and configuration objects reject accessors,
   dangerous keys, and unknown fields. Every generated object is a fresh copy,
   so caller objects are neither mutated nor frozen and instances stay isolated.
   Catalog errors are stable codes with generic messages; a repository or driver
   failure is masked as `CATALOG_READ_FAILED` and never echoes its message or
   input values.

8. **Names map reversibly.** API ids are lowercase dashed identifiers and tool
   names map dashes to underscores, which is reversible because an API id never
   contains an underscore. Invalid ids and reversed inputs are rejected rather
   than silently normalised.

9. **Unknown state is reported as unknown.** Freshness is `unknown` with a
   reason; the module never fabricates a business refresh interval or a value it
   cannot read.

10. **The real validator is installed in a clean environment by one tool step.**
    The tool subproject commits its own lockfile pinned to the validator version
    and an `install.js` that runs `npm ci` inside that directory. Clean CI runs
    exactly `node tools/openapi-validator/install.js` before the catalog tests; a
    missing tool fails the validator test instead of skipping, and the root
    dependency graph is untouched.

## Consequences

- HTTP hosting, `/openapi.json` authentication, and real example execution still
  need the G6 integration review, and the complete dev/test/prod model still
  depends on G4. This package does not claim G6 is complete.
- The catalog only shows what the current bindings, release, and environment
  allow; a definition whose declared parameter source contradicts the runtime
  is refused instead of documented incorrectly.
- The real validator lives in an isolated tool directory. If a project-level
  dependency is preferred, the recorded package and version are ready for the
  reviewer to authorise in a separate MD.
- A clean checkout must run `node tools/openapi-validator/install.js` before the
  catalog tests; the tool is not part of the root dependency graph, and the
  validator test fails (never skips) when it is absent.
- An empty binding allowlist intentionally hides every field. That matches the
  ExecutionService intersection; if a deployment wants "all permitted fields" it
  must list them explicitly in the binding.
- The call deadline covers the whole public call, including document
  construction and `JSON.stringify`; a breach raises `CATALOG_TIMEOUT` with no
  partial document returned. A test seam (`deadlineClock`) makes that check
  deterministic without real waiting.

## Addendum (2026-10-16): the example is checked and run, not promised

Decision 6 said each operation is marked
`x-dataapi-example-execution: pending-service-integration` and that "actually
running an example belongs to the service-integration review". That promise has
been kept and the placeholder is gone:

- Each operation publishes `x-dataapi-example-execution`, the outcome of
  `validateHttpExample` against the operation it accompanies: `{status:
  "validated"}` or `{status: "invalid", reason}`. The check is published *after*
  the operation is otherwise complete, because it reads the operation. It
  refuses an example that disagrees with its own operation in any of: the
  opening comment line, shell metacharacters (`;` `&&` `||` `` ` `` `$(` `|` `>`
  `<`), the request method (including a GET or HEAD example that hides a `-X`
  override), `$DAPI_BASE_URL`, the consumer-credential placeholder as the only
  value that may follow `Authorization: Bearer`, a real-looking `dpat_`/`dapi_`
  credential, one placeholder per declared path/query parameter and no
  placeholder for a parameter that does not exist, and `$DAPI_BODY_JSON` exactly
  when the operation declares a request body.
- A test runs the published example end to end. It fetches the consumer document
  from a running server with that consumer's own credential, substitutes the
  placeholders, executes the command with a real shell and a real curl, and reads
  each part of the command back out of the server's answer: the substituted path
  value in the validation error that names it, the query value in the required
  parameter it satisfies (and the same command without the query string reports
  that parameter missing), the verb in the route that is not found, and the
  credential in the 401. A self-generated example passing its own structural
  check would be circular; running it is what makes `validated` mean something.
- Decision 6's other properties are unchanged: environment placeholders only,
  both path syntaxes emitted as `{name}`, `curl -I` for HEAD, and no real
  credential or invented parameter value in the document.
- The document still publishes no `servers` entry for a consumer-scoped
  document, so `$DAPI_BASE_URL` is the deployment's serving root (`/svc`, or
  `/svc/{env}` for the explicit-environment form). The examples are runnable once
  the caller sets that root, which the ops documentation states; the base URL is
  not something the document can know.
- Consequence for the Consequences list: the module is hosted and authenticated
  in HTTP (`GET /svc/_openapi`, and `/svc/{env}/_openapi`; the caller must be an
  authenticated consumer, and the document is scoped to that consumer's bindings)
  and the examples are executed by the test above, so neither is pending. The
  dev/test/prod model remains G4's.
