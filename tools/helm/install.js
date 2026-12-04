#!/usr/bin/env node
"use strict";

// Fetches the real `helm` binary for this platform into this directory, after
// verifying the release's published sha256 for that exact asset.
//
// Why a binary rather than a wrapper library: `helm lint` and `helm template`
// are the checks that matter — they run the chart's own templates through the
// real Go template engine with the real chart loader. A JavaScript re-render
// would be a second implementation of the thing being tested, and the existing
// helm-chart.test.js already records why that is not enough.
//
// Nothing is installed globally and nothing on PATH is used or modified: the
// binary lands in tools/helm/bin (git-ignored), and the tests invoke it by
// absolute path. `HELM_VERSION` and `HELM_ASSETS` below are the only sources of
// truth for what is downloaded, and tests/deploy/helm-binary.test.js checks
// them against the checksums that ship next to the release.
//
// Provenance, and its limit: the sha256 below was fetched from
// https://get.helm.sh/helm-v3.16.4-<os>-<arch>.<ext>.sha256sum, which is the
// release's own checksum over HTTPS. That proves the download was not corrupted
// or replaced in transit; it does NOT prove the release itself was not
// tampered with, which would need the release's GPG signature (helm publishes
// .asc files, verified against the Helm signing key). That verification is not
// performed here and the report says so rather than implying it.

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const HELM_VERSION = "3.16.4";

// sha256 of each release asset, as published by get.helm.sh for v3.16.4.
const HELM_ASSETS = Object.freeze({
  "linux-amd64": { extension: "tar.gz", sha256: "fc307327959aa38ed8f9f7e66d45492bb022a66c3e5da6063958254b9767d179" },
  "linux-arm64": { extension: "tar.gz", sha256: "d3f8f15b3d9ec8c8678fbf3280c3e5902efabe5912e2f9fcf29107efbc8ead69" },
  "darwin-amd64": { extension: "tar.gz", sha256: "8dc25671120a4af197afe7ad9041fb8e1dd71bc01e5ef73dba1139cbc9e9f44b" },
  "darwin-arm64": { extension: "tar.gz", sha256: "e2442d8f05d53d84c39b869bc5fe5affad247ee2f4c706a040919c146edb1f94" },
  "windows-amd64": { extension: "zip", sha256: "9bb114c12e530a7129fd3d78fc1784e813dd7a6e29e5f9b5af8bc83fd1066d36" },
  "windows-arm64": { extension: "zip", sha256: "a4afeee93031920ec08b7e880c859a159bcd222837a81196cadaeb42408ad0b3" }
});

const directory = __dirname;
const BIN = path.join(directory, "bin");

// Helm names its releases with Go's GOOS/GOARCH (windows/amd64), while Node
// reports win32/x64. The mapping is explicit so an unknown pair fails here
// rather than downloading an asset whose checksum was never pinned.
const PLATFORMS = Object.freeze({
  "win32-x64": "windows-amd64",
  "win32-arm64": "windows-arm64",
  "linux-x64": "linux-amd64",
  "linux-arm64": "linux-arm64",
  "darwin-x64": "darwin-amd64",
  "darwin-arm64": "darwin-arm64"
});

function assetName() {
  const pair = `${process.platform}-${process.arch}`;
  const platform = PLATFORMS[pair];
  if (!platform) {
    throw new Error(`helm ${HELM_VERSION} has no pinned checksum for ${pair}; pinned platforms: ${Object.keys(PLATFORMS).join(", ")}`);
  }
  const asset = HELM_ASSETS[platform];
  if (!asset) {
    throw new Error(
      `helm ${HELM_VERSION} has no pinned checksum for ${platform}; pinned platforms: ${Object.keys(HELM_ASSETS).join(", ")}`
    );
  }
  return { platform, ...asset };
}

function binaryName() {
  return process.platform === "win32" ? "helm.exe" : "helm";
}

function binaryPath() {
  return path.join(BIN, binaryName());
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function archiveName(asset) {
  return `helm-v${HELM_VERSION}-${asset.platform}.${asset.extension}`;
}

async function download(url, destination) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`GET ${url} failed with HTTP ${response.status}`);
  fs.writeFileSync(destination, Buffer.from(await response.arrayBuffer()));
}

function extract(archive, asset, destination) {
  const unpack = path.join(destination, "unpack");
  fs.mkdirSync(unpack, { recursive: true });
  if (asset.extension === "zip") {
    // Expand-Archive ships with PowerShell; tar handles the .tar.gz case.
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${unpack.replace(/'/g, "''")}' -Force`
      ],
      { stdio: "inherit" }
    );
  } else {
    execFileSync("tar", ["-xzf", archive, "-C", unpack], { stdio: "inherit" });
  }
  // Every release archive unpacks to `<goos>-<goarch>/helm[.exe]`.
  const extracted = path.join(unpack, asset.platform, binaryName());
  if (!fs.existsSync(extracted)) throw new Error(`the archive did not contain ${extracted}`);
  fs.mkdirSync(BIN, { recursive: true });
  fs.copyFileSync(extracted, binaryPath());
  fs.chmodSync(binaryPath(), 0o755);
  fs.rmSync(unpack, { recursive: true, force: true });
}

async function main() {
  const asset = assetName();
  if (fs.existsSync(binaryPath())) {
    console.log(`helm already installed at ${binaryPath()}`);
    return;
  }
  const name = archiveName(asset);
  const url = `https://get.helm.sh/${name}`;
  const staging = path.join(directory, "download");
  fs.mkdirSync(staging, { recursive: true });
  const archive = path.join(staging, name);
  console.log(`downloading ${url}`);
  await download(url, archive);
  const actual = sha256(archive);
  if (actual !== asset.sha256) {
    fs.rmSync(archive, { force: true });
    throw new Error(`checksum mismatch for ${name}: expected ${asset.sha256}, got ${actual}; the download was discarded`);
  }
  extract(archive, asset, staging);
  fs.rmSync(staging, { recursive: true, force: true });
  console.log(`helm ${HELM_VERSION} verified (sha256 ${asset.sha256}) and installed at ${binaryPath()}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : error);
    process.exit(1);
  });
}

module.exports = { HELM_VERSION, HELM_ASSETS, assetName, archiveName, binaryPath, sha256 };
