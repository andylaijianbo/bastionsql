"use strict";

// The Helm chart (roadmap Phase 5) and the example server configuration.
//
// This suite reads the chart's source files. The real rendering is checked by
// `tests/deploy/helm-render.test.js`, which runs the pinned Helm binary; this
// one keeps working where that binary is not installed, and covers the parts a
// rendered manifest cannot show — that the templates still contain the guards,
// and that values.yaml stays a starting point rather than a second copy of the
// reference configuration.
//
// What IS checked here:
//
//   * the chart's default configuration is one the real loader accepts — the
//     same `normalizeServerConfig` the server runs at startup, so a typo in
//     values.yaml would fail here rather than crash-loop in a cluster;
//   * the security posture the chart claims (non-root, read-only root
//     filesystem, no privilege escalation, no added capabilities) is actually
//     in the pod spec;
//   * the probes are the real endpoints, and the configuration file the process
//     is told to read is the one the ConfigMap mounts;
//   * no credential is rendered by the chart — every one arrives through a
//     `secretKeyRef`;
//   * the two rails that refuse an unsatisfiable release are still present.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");

const { normalizeServerConfig } = require("../../src/server/config");

const REPO = path.resolve(__dirname, "..", "..");
const CHART = path.join(REPO, "deploy", "helm", "dataapi-studio");

function readChart(relative) {
  return fs.readFileSync(path.join(CHART, relative), "utf8").replace(/\r\n/g, "\n");
}

function chartValues() {
  return yaml.parse(readChart("values.yaml"));
}

test("the chart's default configuration is one the server accepts at startup", () => {
  const values = chartValues();
  // The postgres store body, derived listen port and secrets block that
  // _helpers.tpl renders for these defaults. Only the default shape is needed
  // here: helm-render.test.js drives the real template for the sqlite and
  // memory overrides.
  const normalized = normalizeServerConfig(
    {
      ...values.config,
      listen: { ...values.config.listen, port: values.service.port },
      store: {
        type: values.store.type,
        urlEnv: values.store.urlEnv,
        schema: values.store.schema,
        max: values.store.max,
        connectTimeoutMs: values.store.connectTimeoutMs,
        queryTimeoutMs: values.store.queryTimeoutMs
      },
      secrets: {
        secretKeyEnv: values.secrets.secretKeyKey,
        paramHashKeyEnv: values.secrets.paramHashKeyKey
      }
    },
    {}
  );

  // The chart ships the local-account posture the roadmap asks for: local
  // person credentials survive only for the emergency administrator.
  assert.deepEqual(normalized.localAccounts, {
    enabled: true,
    emergencyAdminOnly: true,
    emergencyAdminIds: [values.bootstrapAdminId]
  });
  // The store is assembled from `store`, not duplicated into `config`, so there
  // is exactly one place a URL variable name can be wrong.
  assert.equal(normalized.store.type, "postgres");
  assert.equal(normalized.store.urlEnv, values.store.urlEnv);
  assert.equal(normalized.store.urlEnv, values.secrets.storeUrlKey);
  // Nothing claims to be delivered when no channel exists.
  assert.equal(normalized.notifications.enabled, false);
  assert.equal(normalized.notifications.reminderChannel, null);
  assert.equal(Object.keys(normalized.notifications.channels).length, 0);
});

test("the reference example configuration is still a valid configuration", () => {
  const raw = yaml.parse(fs.readFileSync(path.join(REPO, "deploy", "studio-server.example.yaml"), "utf8"));
  const normalized = normalizeServerConfig(raw, {});
  // The example documents the sections this batch added.
  assert.deepEqual(normalized.localAccounts, { enabled: true, emergencyAdminOnly: false, emergencyAdminIds: ["admin"] });
  assert.equal(normalized.serviceTokens.allowPersonTokens, true);
  assert.equal(normalized.serviceTokens.personTokenMaxTtlDays, 30);
});

test("the pod spec carries the hardened posture, the real probes and the mounted configuration", () => {
  const values = chartValues();
  const deployment = readChart("templates/deployment.yaml");

  // Hardening is in the pod spec, not only in the image's Dockerfile: the
  // values carry it and the template applies both contexts verbatim.
  assert.equal(values.containerSecurityContext.readOnlyRootFilesystem, true);
  assert.equal(values.containerSecurityContext.allowPrivilegeEscalation, false);
  assert.equal(values.containerSecurityContext.privileged, false);
  assert.deepEqual(values.containerSecurityContext.capabilities.drop, ["ALL"]);
  assert.equal(values.podSecurityContext.runAsNonRoot, true);
  assert.ok(values.podSecurityContext.runAsUser > 0, "a non-root uid is pinned");
  assert.equal(values.podSecurityContext.runAsGroup > 0, true);
  assert.equal(values.podSecurityContext.seccompProfile.type, "RuntimeDefault");
  assert.match(deployment, /securityContext:\n\s+\{\{- toYaml \.Values\.podSecurityContext \| nindent 8 \}\}/);
  assert.match(deployment, /securityContext:\n\s+\{\{- toYaml \.Values\.containerSecurityContext \| nindent 12 \}\}/);

  // The probes are the real endpoints, taken from values so they cannot drift.
  assert.equal(values.probes.readiness.path, "/readyz");
  assert.equal(values.probes.liveness.path, "/healthz");
  assert.equal(values.probes.startup.path, "/healthz");
  assert.match(deployment, /path: \{\{ \.Values\.probes\.readiness\.path \}\}/);
  assert.match(deployment, /port: http/);

  // The process is told to read the file the ConfigMap mounts at the same path.
  assert.match(deployment, /args: \["server", "start", "--config", "\/etc\/dataapi\/studio-server\.yaml"\]/);
  assert.match(deployment, /mountPath: \/etc\/dataapi\n(\s+)readOnly: true/);
  assert.match(readChart("templates/configmap.yaml"), /studio-server\.yaml: \|/);
  // The command is stated in full: `args` alone would be appended to the image
  // ENTRYPOINT and produce a duplicated command line.
  assert.match(deployment, /command: \["node", "src\/cli\/bin\.js"\]/);

  // The only writable path is the export scratch directory, and it is an
  // emptyDir rather than a writable container layer.
  assert.match(deployment, /name: tmp\n(\s+)emptyDir:/);
  assert.match(deployment, /mountPath: \{\{ \.Values\.tmpDir \}\}/);
});

test("the chart renders no credential: every one arrives through a secretKeyRef", () => {
  const values = chartValues();
  const deployment = readChart("templates/deployment.yaml");
  const configmap = readChart("templates/configmap.yaml");

  // The config the server reads names variables; it never carries a value.
  assert.equal(
    /studio-server\.yaml: \|\n\s+\{\{- include "dataapi-studio\.config" \. \| nindent 4 \}\}/.test(configmap),
    true,
    "the ConfigMap body is the rendered configuration, not a hand-written one"
  );
  assert.doesNotMatch(configmap, /valueFrom|secretKeyRef/);

  // Each credential variable is sourced from the Secret, never from a literal.
  for (const key of [values.secrets.secretKeyKey, values.secrets.paramHashKeyKey, values.store.urlEnv]) {
    const literal = new RegExp(`- name: ${key}\\n\\s+value:`);
    assert.doesNotMatch(deployment, literal, `${key} must not be given a literal value`);
  }
  assert.equal(
    (deployment.match(/secretKeyRef:/g) || []).length,
    4,
    "exactly the three required credentials plus the conditional metrics token are read from the Secret"
  );
  assert.match(deployment, /existingSecret \}\}/);
  // No default that looks like a real secret.
  const valuesText = readChart("values.yaml");
  assert.doesNotMatch(valuesText, /(password|passwd|secretkey)\s*:\s*["']?[A-Za-z0-9+/=]{12,}/i);
});

test("the chart's default transport is server TLS, not a plaintext listener", () => {
  const values = chartValues();
  assert.equal(values.tls.enabled, true, "TLS is terminated by the server by default");
  assert.ok(values.tls.existingSecret, "the default TLS Secret must be named");
  assert.equal(values.config.listen.allowInsecureHttp, false);
  assert.equal(values.config.behindTls, false);
  assert.deepEqual(values.config.trustedProxies, [], "no proxy is trusted unless the operator says so");
  assert.equal(values.config.session.secure, true);
});

test("the safety rails that refuse an unsatisfiable release are still wired", () => {
  const helper = readChart("templates/_helpers.tpl");

  // 1. No silent plaintext: server TLS or the complete trusted-proxy opt-in.
  assert.match(helper, /no TLS termination is configured/);
  assert.match(helper, /trusted TLS-terminating proxy/);
  assert.match(helper, /config\.trustedProxies/);

  // 2. emergencyAdminOnly with a bootstrap administrator that is not listed
  //    would produce a release nobody can administer.
  assert.match(helper, /has \.Values\.bootstrapAdminId/);
  assert.match(helper, /values are unsatisfiable: config\.localAccounts\.emergencyAdminOnly is true but bootstrapAdminId/);
  // The shipped defaults satisfy the rail, so it cannot fire on a plain install.
  const values = chartValues();
  assert.equal(values.config.localAccounts.emergencyAdminOnly, true);
  assert.ok(
    values.config.localAccounts.emergencyAdminIds.includes(values.bootstrapAdminId),
    "the default bootstrap administrator is one of the emergency administrators"
  );

  // 3. A non-PostgreSQL store with more than one replica is two writers, one
  //    file (or two independent in-memory databases).
  assert.match(helper, /values are unsatisfiable: store\.type %q is a single-instance fallback/);
  // 4. The listening port has one source: a conflicting config.listen.port is
  //    refused rather than silently overridden.
  assert.match(helper, /config\.listen\.port is %d but service\.port is %d/);
});