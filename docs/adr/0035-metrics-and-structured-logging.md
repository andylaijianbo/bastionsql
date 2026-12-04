# ADR-0035: Bounded Metrics and Structured Logging

## Context

Review 07 requires real Prometheus counters, histograms, and gauges with finite
labels, structured JSON logs that never carry SQL, parameters, passwords,
tokens, codes, or state, a bounded trace id, and exactly-once request outcome
accounting. Unbounded labels (raw URLs, tokens, trace ids) would let a single
client grow memory without limit.

The independent module `src/server/operations/metrics.js` and
`src/server/operations/logging.js` prepare this. The HTTP `/metrics` endpoint,
its authentication, and trace export are not implemented here.

## Decision

1. **Metrics are declared before use with a fixed label allowlist.** A metric
   name is registered explicitly with valid lowercase identifiers. Label keys
   must come from a fixed module-level allowlist (`route`, `method`, `status`,
   `environment`, `outcome`, `operation`, `team`, `api_id`, `consumer_id`,
   `job`, `phase`, `code`, `kind`, `dialect`, `result`), so a caller cannot
   declare `token`, `traceId`, `url`, or any other free-form dimension. The
   reserved label `le` cannot be declared.

2. **Every label has a finite enumeration of allowed values.** Each declared
   label supplies the exact set of values it may take (short strings without
   control characters, or finite numbers). A value outside that set is
   rejected, so a client cannot grow the series count by sending new URLs,
   tokens, or trace ids. The definition also caps the number of values per
   label, the metric definitions, the per-metric series product, and the total
   series budget; exceeding a cap fails instead of growing an unbounded map. A
   metric series is created only when it is first written; reading a series that
   was never written returns `null` rather than a fabricated zero.

3. **Histograms keep cumulative buckets and reserve their generated names.**
   Buckets must be strictly increasing positive numbers. The generated
   `_bucket`, `_sum`, and `_count` names are reserved, so another metric cannot
   be defined under them, and the reserved `le` label is added by the renderer
   rather than by the caller. Observation counts, `_sum`, `_count`, and the
   implicit `+Inf` bucket are maintained explicitly and rendered with correct
   escaping.

4. **Request tracking counts exactly once.** The helper records one in-flight
   increment, one outcome (`success`, `failure`, or `abort`), and one duration
   observation; a second ending call is a no-op, so a finished request cannot
   double count or leave the in-flight gauge raised.

5. **Logs use an explicit, controlled field allowlist.** Only the configured fields are
   emitted, next to a fixed timestamp, level, service, and code. The allowlist
   is not caller-defined: a caller may only select a subset of the module's
   controlled field set (`code`, `phase`, `traceId`, `route`, `method`,
   `status`, `durationMs`, `environment`, `outcome`, `team`, `kind`, `count`,
   `keyVersion`, `policyVersion`), each with its own type and range. A raw
   `message`, `hint`, `sql`, `params`, or `connection` field cannot be added to
   the allowlist, and a name that looks like a secret is rejected. Out-of-range
   or mistyped values are dropped; log errors are stable and do not echo the
   submitted value. The record is passed through the secret marker before it is
   serialized, so a secret-shaped key is written as `0` even if a future field
   name ever collided with the pattern. The internal rules are deeply frozen and
   each logger exposes a frozen copy, so a caller cannot mutate `phase.values`
   or any other shared rule. Log entries are read through property descriptors:
   an accessor property is rejected without being invoked. `route` accepts only
   a routed path template; a full URL, userinfo, query string, fragment, or
   dot-segment is rejected rather than written to the sink.

6. **Trace ids are bounded and validated.** Generated trace ids are 32 hex
   characters; validation accepts 8..64 characters from `[A-Za-z0-9_-]` and
   rejects control characters and over-long values.

7. **Metric accumulators never overflow or half-count.** A counter, gauge, or
   histogram observation that would reach a non-finite value is rejected and the
   stored value is left unchanged, so a reported total is always a real finite
   number and a failed observation does not leave a partial count.
   `beginRequest` validates that the three request metrics share the same label
   keys and the same allowed value sets, that the clock returns a finite number,
   and that every series it may touch has capacity, before it changes anything.
   `finish` pre-checks the counter and histogram accumulations and then commits
   the in-flight decrement, duration observation, and outcome count together, so
   a failed finish leaves the request open and exactly one final outcome is
   recorded. A negative clock delta is clamped to zero.

8. **`redactSecrets` states its boundary.** It marks secret-shaped keys as `0`
   and bounds the structure (depth, key count, string length), skips accessor
   properties without invoking them, and builds a null-prototype result so a
   `__proto__` key cannot pollute prototypes. It does not claim that values
   under other keys are safe; emitted records must go through the controlled
   structured logger.

## Consequences

- `/metrics` exposure, its authentication (separate service account or
  admin/auditor), scrape examples, and alert rules remain a separate review.
- A trace adapter interface is not implemented here; the module does not claim
  any collector is configured or receiving spans.
- Alert thresholds, retention of metrics, and the monitoring deployment are
  enterprise decisions and are intentionally not fixed here.

## Addendum (2026-10-16): the trace adapter seam

The two Consequences above that were still open when they were written have
since been closed, and this records how — the decisions above are unchanged.

**`/metrics` is exposed and authenticated.** `servingMetrics` is rendered at
`GET /metrics` only for a caller presenting the configured
`DATAAPI_METRICS_TOKEN` or a platform-administrator/auditor author token; a
rejected credential is counted and no body is written. The label sets are the
bounded enumerations of `src/server/operations/serving-metrics.js` (route,
method, status class, outcome, job, pool kind/phase, rate-limit and auth
result), so the earlier "no raw URL, token or trace id can become a label"
property holds at the endpoint. `deploy/helm/` carries a `values.yaml` whose
defaults are checked against the real configuration loader, and the chart's
`serviceMonitor` block scrapes that endpoint with the bearer token.

**The trace adapter seam is implemented.** `src/server/operations/tracing.js`
defines it and the serving path uses it:

1. **The default is a real no-op that says so.** `tracing.adapter` defaults to
   `none`; `describe()` reports `exporting: false` and a reason, and
   `GET /manage/system/tracing` publishes exactly that. No screen, document or
   log may claim spans are leaving the process when none are (ADR-0024).
2. **Only the delivered shape reaches an adapter.** A span carries the trace id,
   the bounded *route bucket* (never the raw path), the method, the environment,
   and the final status/duration/outcome. SQL, parameters, tokens, data source
   ids, consumer ids and binding ids are not part of the contract — the same
   cardinality and secret discipline the metrics registry and the structured
   logger already follow.
3. **A deployment bridges by registering a factory.** `registerTraceAdapter`
   refuses a duplicate or malformed name, and the adapter object is validated at
   construction, so a missing member is a startup failure rather than a
   silently skipped span. Configuration carries only the adapter's *name*; a
   factory receives what the embedding application injects, so no collector
   endpoint or credential is written into a configuration file.
4. **Tracing cannot become the outage.** A `startRequestSpan` or `end` that
   throws is swallowed, and an adapter that returns a malformed span is ignored;
   the request it describes is unaffected. The adapter is flushed once, after
   the listener has stopped, from the bounded shutdown path.
5. **The span's outcome vocabulary is the metrics one** (`success`, `failure`,
   `abort`), so a backend joined to this service's metrics cannot disagree with
   it about what "failed" means.

`tests/server/tracing-adapter.test.js` pins all five, including that no
credential present on a request reaches the adapter.
