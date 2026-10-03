# Operational defaults

The first PRD baseline uses conservative internal-platform defaults.

DataAPI Studio uses Nexus Repository for the internal Python package registry, `pip-audit` and OSV-Scanner for Python package vulnerability scanning, Trivy for runtime image and file system scanning, and Dependency-Track for long-term SBOM governance when available.

Audit hot data is retained for 180 days and archived for 3 years. Run history details are retained for 90 days, while aggregated run metrics are retained for 1 year.

The first-version data sources are PostgreSQL, MySQL, SQL Server, and ClickHouse.

Default API SLA targets are p95 latency under 500 ms, default timeout of 3 seconds, maximum timeout of 10 seconds unless explicitly approved, default rate limit of 100 requests per minute per API, and platform availability of 99.9%.

## Scope update (2026-10-03)

The first delivery executes against one data source dialect, selected with the pilot service; the four-source list remains the product target. Timeout, rate-limit, and retention defaults apply to the read-only execution path.
