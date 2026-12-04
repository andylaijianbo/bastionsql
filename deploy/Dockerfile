# DataAPI Studio server image (single instance or in-cluster peer).
#
# The image is intentionally minimal and runs as a non-root user with a
# read-only application layer: only the mounted configuration and the writable
# data/tmp paths may change. Secrets are never baked in; they arrive as
# environment variables referenced by name from the configuration file.
#
# This file was authored from the real server entry point
# (`node src/cli/bin.js server start --config ...`) and the real health probes
# `/healthz` and `/readyz`. There is no Docker engine in the authoring
# environment, so it has NOT been built or run here; the deployment gate in the
# roadmap stays open until a clean environment executes it. What is checked
# locally is the instruction stream, by tests/deploy/dockerfile.test.js against
# the parsed file — including that the entry point is a command the CLI
# dispatches and that the health check probes the port the server listens on.

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    DATAAPI_CONFIG=/etc/dataapi/studio-server.yaml

WORKDIR /app

# Production dependencies only. `--ignore-scripts` keeps a dependency's install
# script from running arbitrary code in the build; every runtime dependency here
# is pure JS (pg, yaml, ldapts, mysql2, node-sql-parser).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Application code and the static workbench assets served by the server.
COPY src ./src
COPY index.html styles.css app.js ./

# Writable, controlled paths: the SQLite fallback / export scratch space only.
# PostgreSQL deployments keep everything outside the image.
RUN mkdir -p /data /tmp/dataapi && chown -R node:node /app /data /tmp/dataapi

USER node

EXPOSE 4174
VOLUME ["/data"]

# The readiness probe is the real /readyz endpoint, which verifies the store is
# migrated and readable instead of only checking that the process is alive.
#
# The port is read from the same configuration the server reads, not hardcoded:
# `listen.port` (or `--port`) decides where the server listens, and a literal
# would leave a deployment on any other port permanently unhealthy. There is no
# DATAAPI_PORT because nothing in the server reads one. DATAAPI_CONFIG is the
# health check's view of the configuration path; if `args` overrides --config,
# set DATAAPI_CONFIG to the same path so the check follows it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const { loadServerConfig } = require('/app/src/server/config.js'); const { config } = loadServerConfig(process.env.DATAAPI_CONFIG || '/etc/dataapi/studio-server.yaml'); const port = config.listen.port; fetch('http://127.0.0.1:' + port + '/readyz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# One process, one entry point. Signals reach the server directly (PID 1 with
# the default signal handling of `node`), so the bounded graceful shutdown runs.
ENTRYPOINT ["node", "src/cli/bin.js", "server", "start", "--config", "/etc/dataapi/studio-server.yaml"]
