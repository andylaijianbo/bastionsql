# Governance

BastionSQL is maintained by the people listed in [MAINTAINERS.md](MAINTAINERS.md). This page describes how decisions are made, how the public interfaces are versioned, and how changes to them are announced.

## Decisions

- **Everyday changes** (bug fixes, tests, docs, internal refactors) are merged by a maintainer once CI passes and a reviewer other than the author has approved. While the project has a single maintainer, that maintainer may merge their own changes after CI passes.
- **Architecture and behavior decisions** are recorded as ADRs in [docs/adr/](docs/adr/) before or with the change. An ADR states the context, the decision and its consequences, and is accepted by a maintainer in the pull request that adds it.
- **Security-relevant changes** (authentication, authorization, the SQL firewall, the audit chain, key handling) need a regression test that fails without the change. Vulnerabilities are reported privately as described in [SECURITY.md](SECURITY.md), never in public issues.
- **Disagreements** are resolved in the pull request or issue. If maintainers cannot agree, the lead maintainer decides and records the reasoning.

## Becoming a maintainer

Contributors who have landed sustained, high-quality changes and reviews in an area can be nominated by an existing maintainer. Nominations are decided by consensus of the current maintainers and recorded in MAINTAINERS.md. Maintainers who are inactive for six months move to the emeritus list.

## Versioning

BastionSQL follows [Semantic Versioning](https://semver.org/). The public interfaces covered by it are:

| Interface | Compatibility promise within a major version |
| --- | --- |
| Data Plane HTTP (`/svc/*`, `/svc/_openapi`, `/svc/_catalog`) | Existing paths, parameters and response fields keep working. |
| Control Plane HTTP (`/api/v1/*`, `/auth/*`, `/oauth/*`, `/scim/v2/*`) as documented in [`api/openapi/control-v1.yaml`](api/openapi/control-v1.yaml) | Documented operations keep working. Undocumented routes are internal. |
| MCP tools, prompts and resources on `/mcp` and `/mcp-author` | Tool and prompt names, required arguments and result fields keep working. New optional arguments and fields may be added. |
| Error codes (`BASTION_*`, see [docs/errors.md](docs/errors.md)) | Codes are not renamed or reused for a different meaning. |
| API definition format (YAML/JSON contracts, `params[]`, `fields[]`) | Definitions that validate keep validating and compile to the same behavior. |
| CLI commands and flags | Existing commands and flags keep working. Output marked as human-readable may change; `-o json` output follows the HTTP promise. |
| Configuration (`BASTION_*` environment variables, Helm values) | Existing settings keep their meaning. |
| SDKs (`sdk/typescript`, `sdk/python`) | Public classes and methods keep their signatures. |

Not covered: Go packages under `internal/` (not importable by other modules), the Workbench UI layout, log message text, and metrics marked experimental in their `# HELP` text.

MCP protocol versions follow the official MCP SDK; BastionSQL supports every protocol version the pinned SDK negotiates.

## Deprecation policy

1. A deprecation is announced in [CHANGELOG.md](CHANGELOG.md) under the release that introduces it, with the replacement.
2. Where the interface allows it, deprecated items are marked in place: `deprecated: true` in OpenAPI, a `Deprecation` note in tool descriptions, or a warning in CLI output.
3. A deprecated item keeps working for at least one minor release and at least 90 days, and is removed only in the next major version.
4. Security fixes may shorten this when keeping the old behavior would leave users exposed. The CHANGELOG then says so explicitly.

Currently deprecated: none.

Items deprecated for 2.0 and now removed in 2.0.0:
- The `{"error": {...}}` envelope inside HTTP error bodies (read RFC 9457 top-level `code` and `detail` instead).
- The `remediation` compatibility property on Python `BastionError` and TypeScript `BastionError` (use `action`, `remediation_hint` / `remediationHint`, `retryable`).
- `bastionsql://contracts/{env}/{apiId}` MCP resource URIs (use `bastion://contracts/{env}/{apiId}` with a URL-escaped `apiId`).
- OAuth access tokens without an RFC 8707 audience (resource servers reject audience-less tokens and `resource` is required on `/oauth/authorize` and token grants).

Deprecation timing note: the deprecations above were announced during pre-release 2.0 development (`Unreleased` in CHANGELOG) before any `v1.x` release tag had been published. Because no tagged 1.x release was distributed, 2.0 removes them without a separate 1.x minor cycle, recorded here explicitly under policy rule 3.
