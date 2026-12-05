"use strict";

// The Helm chart rendered by the real Helm binary (roadmap Phase 5).
//
// `tests/deploy/helm-chart.test.js` checks the chart's values and templates as
// text. That cannot catch what only the template engine sees: a `.Values` path
// that does not exist renders as `<no value>` rather than failing, an
// `include` that no longer resolves, a `fail` guard that never fires, or YAML
// that parses as text but not as a manifest. This suite runs the real
// `helm lint` and `helm template` from tools/helm/install.js and then reads the
// rendered manifests as data.
//
// The binary is downloaded and checksum-verified per machine, never committed.
// If it is absent the suite fails with the install command instead of skipping:
// a deployment check that quietly does nothing is worse than one that is
// missing.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");

const { normalizeServerConfig } = require("../../src/server/config");
const { HELM_VERSION, HELM_ASSETS, binaryPath, assetName } = require("../../tools/helm/install");

const REPO = path.resolve(__dirname, "..", "..");
const CHART = path.join(REPO, "deploy", "helm", "dataapi-studio");
const RELEASE = "studio";

function helmBinary() {
  const binary = binaryPath();
  if (!fs.existsSync(binary)) {
    assert.fail(`the real Helm binary is not installed; run: node tools/helm/install.js (pins helm ${HELM_VERSION})`);
  }
  return binary;
}

function helm(args, options = {}) {
  // The binary is invoked by absolute path: nothing is taken from PATH and no
  // other helm installation on the machine can change the result.
  return execFileSync(helmBinary(), args, { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

function template(extra = []) {
  return helm([
    "template",
    RELEASE,
    CHART,
    "--set",
    "image.repository=dataapi-studio",
    "--set",
    "image.tag=1.0.0",
    ...extra
  ]);
}

/** The rendered documents, keyed by `kind` (one document per kind here). */
function documents(rendered) {
  const parsed = yaml.parseAllDocuments(rendered).map((document) => document.toJS());
  return parsed.filter((document) => document && document.kind);
}

function byKind(rendered, kind) {
  const found = documents(rendered).filter((document) => document.kind === kind);
  assert.equal(found.length, 1, `the chart renders exactly one ${kind}`);
  return found[0];
}

/** The `studio-server.yaml` the ConfigMap carries, as text. */
function configText(rendered) {
  const configMap = byKind(rendered, "ConfigMap");
  return configMap.data["studio-server.yaml"];
}

test("the pinned Helm release is the one this suite runs", () => {
  assert.equal(HELM_VERSION, "3.16.4");
  // Every platform the installer can select has a pinned checksum, so no
  // platform silently downloads an unverified asset.
  for (const [platform, asset] of Object.entries(HELM_ASSETS)) {
    assert.match(platform, /^(linux|darwin|windows)-(amd64|arm64)$/);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/, `${platform} needs a full sha256`);
    assert.ok(["tar.gz", "zip"].includes(asset.extension));
  }
  const version = helm(["version", "--short"]).trim();
  assert.match(version, new RegExp(`^v${HELM_VERSION.replace(/\./g, "\\.")}\\+g[0-9a-f]+$`), `unexpected helm version: ${version}`);
  const selected = assetName();
  assert.ok(HELM_ASSETS[selected.platform], "the selected platform is one of the pinned ones");
});

test("helm lint accepts the chart with its own defaults", () => {
  const output = helm(["lint", CHART]);
  assert.match(output, /0 chart\(s\) failed/);
});

test("the rendered configuration is one the server's own loader accepts", () => {
  const rendered = template();
  const text = configText(rendered);
  // The strict normalizer the server runs at startup: an unknown key is an
  // error there, and therefore an error here rather than a crash-loop later.
  const config = normalizeServerConfig(yaml.parse(text), {});
  assert.equal(config.environment, "prod");
  assert.equal(config.store.type, "postgres");
  assert.equal(config.store.urlEnv, "DATAAPI_STORE_PG_URL");
  // The port the Service, the container and the probes all use is the one the
  // process will listen on.
  assert.equal(config.listen.port, 4174);
});

test("the default render terminates TLS in the server and mounts the TLS Secret", () => {
  const rendered = template();
  const raw = yaml.parse(configText(rendered));
  const config = normalizeServerConfig(raw, {});
  assert.equal(config.listen.allowInsecureHttp, false);
  assert.deepEqual(config.listen.tls, {
    cert: "/etc/dataapi/tls/tls.crt",
    key: "/etc/dataapi/tls/tls.key"
  });
  const deployment = byKind(rendered, "Deployment");
  const pod = deployment.spec.template.spec;
  const container = pod.containers[0];
  const mount = container.volumeMounts.find((entry) => entry.mountPath === "/etc/dataapi/tls");
  assert.ok(mount, "the TLS material must be mounted where listen.tls points");
  assert.equal(mount.readOnly, true);
  const volume = pod.volumes.find((entry) => entry.name === mount.name);
  assert.ok(volume.secret, "the TLS volume must come from a Secret");
  assert.equal(volume.secret.secretName, "dataapi-studio-tls");
});

test("proxy mode renders only when allowInsecureHttp, behindTls and trustedProxies are all explicit", () => {
  const rendered = template([
    "--set",
    "tls.enabled=false",
    "--set",
    "config.listen.allowInsecureHttp=true",
    "--set",
    "config.behindTls=true",
    "--set",
    "config.trustProxy=true",
    "--set",
    "config.trustedProxies[0]=10.42.0.0/16"
  ]);
  const raw = yaml.parse(configText(rendered));
  const config = normalizeServerConfig(raw, {});
  assert.equal(config.listen.allowInsecureHttp, true);
  assert.equal(config.listen.tls, null);
  assert.equal(config.behindTls, true);
  assert.deepEqual(config.trustedProxies, ["10.42.0.0/16"]);
  const pod = byKind(rendered, "Deployment").spec.template.spec;
  assert.equal(pod.containers[0].volumeMounts.some((entry) => entry.name === "tls"), false);
  assert.equal(pod.containers[0].readinessProbe.httpGet.scheme, "HTTP");

  // The opt-in is all-or-nothing. A plaintext listener without a trusted proxy
  // range would carry session cookies with no evidence of TLS termination.
  assert.throws(
    () =>
      template([
        "--set",
        "tls.enabled=false",
        "--set",
        "config.listen.allowInsecureHttp=true",
        "--set",
        "config.behindTls=true"
      ]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /trusted TLS-terminating proxy/);
      return true;
    }
  );

  assert.throws(
    () => template(["--set", "tls.enabled=false"]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /no TLS termination is configured/);
      return true;
    }
  );
});

test("every container port, probe and service port agrees with the rendered configuration", () => {
  const rendered = template();
  const config = normalizeServerConfig(yaml.parse(configText(rendered)), {});
  const deployment = byKind(rendered, "Deployment");
  const container = deployment.spec.template.spec.containers[0];
  assert.equal(container.ports[0].containerPort, config.listen.port);
  assert.equal(container.ports[0].name, "http");
  const service = byKind(rendered, "Service");
  assert.equal(service.spec.ports[0].port, config.listen.port);
  assert.equal(service.spec.ports[0].targetPort, "http");
  // The probes address the port by name, so they follow the container port
  // rather than repeating a number that could drift from it.
  for (const probe of ["readinessProbe", "livenessProbe", "startupProbe"]) {
    assert.equal(container[probe].httpGet.port, "http", `${probe} must address the named port`);
    assert.equal(container[probe].httpGet.scheme, "HTTPS", `${probe} must use the listener's TLS scheme`);
  }
  assert.equal(container.readinessProbe.httpGet.path, "/readyz");
  assert.equal(container.livenessProbe.httpGet.path, "/healthz");
});

test("the ServiceMonitor scrapes the listener's scheme and takes TLS verification from values", () => {
  const rendered = template(["--set", "serviceMonitor.enabled=true"]);
  const endpoint = byKind(rendered, "ServiceMonitor").spec.endpoints[0];
  assert.equal(endpoint.scheme, "https", "the default listener is TLS, so the scrape must follow it");
  // No insecure default: verification material is an explicit operator choice.
  assert.equal(endpoint.tlsConfig, undefined);

  const configured = template([
    "--set",
    "serviceMonitor.enabled=true",
    "--set",
    "serviceMonitor.tlsConfig.insecureSkipVerify=true"
  ]);
  assert.deepEqual(byKind(configured, "ServiceMonitor").spec.endpoints[0].tlsConfig, { insecureSkipVerify: true });
});

test("service.port is the single source of the listening port, and a conflicting config.listen.port is refused", () => {
  // Overriding the Service port must move the process with it, or the probes
  // and the Service would address a port nothing serves.
  const rendered = template(["--set", "service.port=8080"]);
  const config = normalizeServerConfig(yaml.parse(configText(rendered)), {});
  assert.equal(config.listen.port, 8080);
  const deployment = byKind(rendered, "Deployment");
  assert.equal(deployment.spec.template.spec.containers[0].ports[0].containerPort, 8080);
  assert.equal(byKind(rendered, "Service").spec.ports[0].port, 8080);
  // Naming a different port in the configuration is a contradiction, not a
  // value the chart could silently ignore.
  assert.throws(
    () => template(["--set", "service.port=8080", "--set", "config.listen.port=5000"]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /config\.listen\.port/);
      assert.match(text, /service\.port/);
      return true;
    }
  );
});

test("the rendered command is the image's own entry point", () => {
  const rendered = template();
  const deployment = byKind(rendered, "Deployment");
  const container = deployment.spec.template.spec.containers[0];
  // Stated in full rather than relying on the image's ENTRYPOINT: `args` alone
  // would append to it and duplicate the command line.
  assert.deepEqual(container.command, ["node", "src/cli/bin.js"]);
  assert.deepEqual(container.args, ["server", "start", "--config", "/etc/dataapi/studio-server.yaml"]);
  // The file that command reads is the one the ConfigMap mounts: the mount is
  // the directory, and the ConfigMap's only key is the file inside it.
  const mount = container.volumeMounts.find((entry) => "/etc/dataapi/studio-server.yaml".startsWith(entry.mountPath + "/"));
  assert.ok(mount, "the configuration directory must be mounted where the command reads it");
  assert.equal(mount.readOnly, true);
  const volume = deployment.spec.template.spec.volumes.find((entry) => entry.name === mount.name);
  assert.ok(volume.configMap, "the configuration volume must come from the ConfigMap");
  const configMap = byKind(rendered, "ConfigMap");
  assert.deepEqual(Object.keys(configMap.data), ["studio-server.yaml"], "the mount must carry exactly the file the command reads");
});

test("no credential is rendered: every secret arrives through a secretKeyRef", () => {
  const rendered = template();
  const container = byKind(rendered, "Deployment").spec.template.spec.containers[0];
  // The configuration carries the *names* of the variables the Deployment
  // injects. Only names: the chart has no Secret template, so no material can
  // reach the ConfigMap or the release history.
  const config = normalizeServerConfig(yaml.parse(configText(rendered)), {});
  assert.equal(config.secrets.secretKeyEnv, "DATAAPI_SECRET_KEY");
  assert.equal(config.secrets.paramHashKeyEnv, "DATAAPI_PARAM_HASH_KEY");
  const renderedConfig = yaml.parse(configText(rendered));
  assert.deepEqual(
    Object.keys(renderedConfig.secrets).sort(),
    ["paramHashKeyEnv", "secretKeyEnv"],
    "the ConfigMap may carry only the variable names the Deployment injects"
  );
  // Those two names are supplied by the Deployment, and both are references —
  // never a literal in the manifest.
  for (const name of [config.secrets.secretKeyEnv, config.secrets.paramHashKeyEnv]) {
    const entry = container.env.find((item) => item.name === name);
    assert.ok(entry, `${name} must be present in the container environment`);
    assert.ok(entry.valueFrom && entry.valueFrom.secretKeyRef, `${name} must come from a Secret`);
    assert.equal(typeof entry.value, "undefined", `${name} must not carry a literal value`);
  }
  // No rendered document contains a value that looks like a key. The chart has
  // no Secret template at all, so nothing can be baked into the release.
  assert.equal(documents(rendered).filter((document) => document.kind === "Secret").length, 0);
});

test("the rendered pod keeps the posture the chart claims", () => {
  const rendered = template();
  const pod = byKind(rendered, "Deployment").spec.template.spec;
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
  const container = pod.containers[0];
  assert.equal(container.securityContext.readOnlyRootFilesystem, true);
  assert.equal(container.securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
  // A read-only root filesystem needs somewhere writable to put the tmp path.
  assert.ok(container.volumeMounts.some((mount) => mount.mountPath === "/tmp/dataapi"));
});

test("a renamed secret variable is the name the rendered configuration references", () => {
  // The Deployment injects values under the configured names; without the
  // matching `secrets` block the process would read the schema defaults and
  // refuse to start with "missing required secret environment variables".
  const rendered = template([
    "--set",
    "secrets.secretKeyKey=STUDIO_SECRET_KEY",
    "--set",
    "secrets.paramHashKeyKey=STUDIO_PARAM_KEY"
  ]);
  const config = normalizeServerConfig(yaml.parse(configText(rendered)), {});
  assert.equal(config.secrets.secretKeyEnv, "STUDIO_SECRET_KEY");
  assert.equal(config.secrets.paramHashKeyEnv, "STUDIO_PARAM_KEY");
  const container = byKind(rendered, "Deployment").spec.template.spec.containers[0];
  for (const name of [config.secrets.secretKeyEnv, config.secrets.paramHashKeyEnv]) {
    const entry = container.env.find((item) => item.name === name);
    assert.ok(entry, `${name} must be present in the container environment`);
    assert.ok(entry.valueFrom && entry.valueFrom.secretKeyRef, `${name} must come from a Secret`);
  }
});

test("a SQLite store with more than one replica is refused by the template, and one replica gets a writable /data", () => {
  // The guard is a `fail`, so the render itself must exit non-zero and say why.
  assert.throws(
    () => template(["--set", "store.type=sqlite", "--set", "replicaCount=2"]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /unsatisfiable/);
      assert.match(text, /single-instance/);
      return true;
    }
  );
  // And the same values with one replica render.
  const rendered = template(["--set", "store.type=sqlite", "--set", "replicaCount=1"]);
  const config = normalizeServerConfig(yaml.parse(configText(rendered)), {});
  assert.equal(config.store.type, "sqlite");
  // The file-backed store writes to /data; the pod runs with a read-only root
  // filesystem, so that path must be a mounted writable volume.
  const pod = byKind(rendered, "Deployment").spec.template.spec;
  const mount = pod.containers[0].volumeMounts.find((entry) => entry.mountPath === "/data");
  assert.ok(mount, "sqlite mode must mount a writable /data");
  const volume = pod.volumes.find((entry) => entry.name === mount.name);
  assert.ok(volume, "the /data mount must name a declared volume");
  assert.ok(volume.emptyDir || volume.persistentVolumeClaim, "the /data volume must be writable");
  // A postgres URL is irrelevant here, and requiring a Secret key that is not
  // part of this deployment would block the container before startup.
  assert.equal(pod.containers[0].env.find((entry) => entry.name === "DATAAPI_STORE_PG_URL"), undefined);
});

test("an in-memory store renders only the keys that apply to it", () => {
  // The server rejects a pool budget or a URL for store.type 'memory', so a
  // chart that rendered the union would produce a crash loop.
  const rendered = template(["--set", "store.type=memory", "--set", "replicaCount=1"]);
  const raw = yaml.parse(configText(rendered));
  assert.deepEqual(raw.store, { type: "memory" });
  assert.equal(normalizeServerConfig(raw, {}).store.type, "memory");
  const pod = byKind(rendered, "Deployment").spec.template.spec;
  assert.equal(pod.containers[0].env.find((entry) => entry.name === "DATAAPI_STORE_PG_URL"), undefined);
  // In-memory state is per process, so more than one replica would be two
  // independent databases.
  assert.throws(
    () => template(["--set", "store.type=memory", "--set", "replicaCount=2"]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /single-instance/);
      return true;
    }
  );
});

test("an emergency-only local account that is not an emergency admin is refused", () => {
  assert.throws(
    () =>
      template([
        "--set",
        "config.localAccounts.emergencyAdminOnly=true",
        "--set",
        "bootstrapAdminId=someone-else"
      ]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /unadministrable/);
      return true;
    }
  );
});

test("config.role renders control or data single role and refuses invalid roles", () => {
  for (const role of ["control", "data"]) {
    const rendered = template(["--set", `config.role=${role}`]);
    const config = normalizeServerConfig(yaml.parse(configText(rendered)), {});
    assert.equal(config.role, role);
  }
  assert.throws(
    () => template(["--set", "config.role=invalid-role"]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /unknown role/);
      return true;
    }
  );
});

test("splitPlanes.enabled=true renders separate control and data Deployments, Services, and ConfigMaps on PostgreSQL", () => {
  const rendered = template([
    "--set",
    "splitPlanes.enabled=true",
    "--set",
    "splitPlanes.control.replicaCount=2",
    "--set",
    "splitPlanes.data.replicaCount=4"
  ]);
  const docs = documents(rendered);
  const deployments = docs.filter((d) => d.kind === "Deployment");
  const services = docs.filter((d) => d.kind === "Service");
  const configMaps = docs.filter((d) => d.kind === "ConfigMap");

  assert.equal(deployments.length, 2);
  assert.equal(services.length, 2);
  assert.equal(configMaps.length, 2);

  const controlDep = deployments.find((d) => d.metadata.name.endsWith("-control"));
  const dataDep = deployments.find((d) => d.metadata.name.endsWith("-data"));
  assert.ok(controlDep);
  assert.ok(dataDep);
  assert.equal(controlDep.spec.replicas, 2);
  assert.equal(dataDep.spec.replicas, 4);

  for (const cm of configMaps) {
    const cfg = normalizeServerConfig(yaml.parse(cm.data["studio-server.yaml"]), {});
    const expectedRole = cm.metadata.name.endsWith("-control-config") ? "control" : "data";
    assert.equal(cfg.role, expectedRole);
    assert.equal(cfg.store.type, "postgres");
  }

  assert.throws(
    () => template(["--set", "splitPlanes.enabled=true", "--set", "store.type=sqlite", "--set", "replicaCount=1"]),
    (error) => {
      const text = `${error.stderr || ""}${error.stdout || ""}${error.message}`;
      assert.match(text, /splitPlanes requires store\.type 'postgres'/);
      return true;
    }
  );
});
