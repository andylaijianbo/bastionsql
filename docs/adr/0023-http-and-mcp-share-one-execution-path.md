# HTTP and MCP share one execution path

Published SQL APIs are consumable through two channels: an HTTP route derived from the release's `method` and `path`, and an MCP server whose tools are generated from releases the calling consumer is bound to. Both channels are thin adapters over one Execution Service that authenticates, checks the binding, binds parameters, executes the Active Release, applies field permission, and writes an Invocation Record.

Rules:

- A tool's name, description, input schema, and output schema come only from the release's Definition Files (`description`, parameter and field descriptions, types, freshness). A release without the required descriptions cannot be activated.
- Every call, from either channel, writes one Invocation Record: consumer, effective binding, API, release, channel, outcome code, duration, row count, returned field names, parameter hash, and trace ID. Result contents and credentials are not recorded by default.
- Error responses use ADR-0007 codes on both channels; MCP returns them as tool errors carrying the same code and trace ID.

## Scope

This selects the consumption protocols left open by ADR-0016. It does not make the local `dataapi serve` routes a public API; those remain workbench-only.

## Consequences

Agent consumption and system consumption cannot drift in authorization or audit. Business meaning becomes part of the definition, because agents select tools from it.
