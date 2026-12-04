"use strict";

/**
 * Shared harness for running a real MySQL server for integration tests.
 *
 * MySQL is prepared from the official Windows "noinstall" ZIP, which ships the
 * full server. Nothing is registered as a Windows service, nothing is added to
 * PATH, and no existing MySQL installation or database is touched: everything
 * runs from a per-run temporary data directory on a dynamic loopback port.
 *
 * Rules deliberately mirror the PostgreSQL harness (review-10/14/23):
 *   - only directories created by THIS process may be deleted;
 *   - a deletion is refused unless the resolved path is still inside the OS
 *     temp root and registered as owned;
 *   - a server process is only killed when its command line references this
 *     run's own data directory (never an arbitrary PID or another instance);
 *   - startup, the version probe and teardown are all bounded;
 *   - a failed start cleans up (process tree, temp directory) and reports the
 *     attempt instead of pretending success;
 *   - SIGINT/SIGTERM and failures unwind the same way.
 *
 * The downloaded artifact is verified against the vendor-published MD5 file
 * fetched over HTTPS, and the detached PGP signature material is recorded
 * (issuer fingerprint + file hash). GPG verification is attempted when a `gpg`
 * binary is available; otherwise the signature is reported as
 * present-but-unverified rather than as a passing vendor-signature check.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const TEST_MYSQL_URL_ENV = "DATAAPI_TEST_MYSQL_URL";
const TEST_MYSQL_VERSION_ENV = "DATAAPI_TEST_MYSQL_VERSION";
/** "1" gates tests that actually start a server, so a PostgreSQL run never downloads MySQL. */
const TEST_MYSQL_HARNESS_ENV = "DATAAPI_TEST_MYSQL_HARNESS";

const MYSQL_VERSION = "8.4.11";
const MYSQL_ZIP_NAME = `mysql-${MYSQL_VERSION}-winx64.zip`;
const MYSQL_EXTRACTED_DIR = `mysql-${MYSQL_VERSION}-winx64`;
const MYSQL_DOWNLOAD_BASE = "https://cdn.mysql.com/Downloads/MySQL-8.4";
const MYSQL_DOWNLOAD_URL = `${MYSQL_DOWNLOAD_BASE}/${MYSQL_ZIP_NAME}`;
const MYSQL_MD5_URL = `${MYSQL_DOWNLOAD_URL}.md5`;
const MYSQL_ASC_URL = `${MYSQL_DOWNLOAD_URL}.asc`;
/** Vendor-published archive size (HEAD Content-Length). */
const MYSQL_EXPECTED_BYTES = 281191914;

const EMBEDDED_DEFAULT_USER = "dataapi";
const EMBEDDED_DEFAULT_DATABASE = "dataapi_test";
const EMBEDDED_HOST = "127.0.0.1";
const EMBEDDED_TEMP_PREFIX = "dataapi-mysql-test-";
const OWNED_PROCESS_NAMES = ["mysqld", "mysqld.exe", "mysqladmin", "mysqladmin.exe"];

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_INIT_TIMEOUT_MS = 3 * 60 * 1000;
const DEFAULT_STARTUP_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 30000;
const DEFAULT_QUERY_TIMEOUT_MS = 15000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 30000;

/** Directories created by this process (real path -> owner token). */
const ownedTempDirs = new Map();

/**
 * This module never patches child_process globally: the PostgreSQL harness owns
 * that workaround for its own transitive dependency. Every helper this module
 * spawns passes `windowsHide: true` explicitly instead.
 */
const OWNER_MARKER_NAME = ".dataapi-mysql-harness-owner.json";
const OWNER_MARKER_KIND = "dataapi-mysql-harness-owner";

// ---------------------------------------------------------------- url helpers

function redactMysqlUrl(url) {
  if (!url) return "<empty>";
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return "<unparsable connection url>";
  }
}

function parseMysqlUrl(url) {
  const parsed = new URL(url);
  const sslParam = parsed.searchParams.get("ssl") || parsed.searchParams.get("sslmode");
  return {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 3306,
    database: parsed.pathname.replace(/^\//, ""),
    user: parsed.username ? decodeURIComponent(parsed.username) : "",
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
    ssl: sslParam === "true" || sslParam === "require" ? true : undefined
  };
}

function buildMysqlUrl({ user, password, host, port, database }) {
  return `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

// ------------------------------------------------------------- temp ownership

function isInsideDirectory(parentDir, candidate) {
  const parent = path.resolve(parentDir);
  const candidatePath = path.resolve(candidate);
  return candidatePath === parent || candidatePath.startsWith(parent + path.sep);
}

/** Real path when the target exists, resolved path otherwise. */
function realPathOf(target) {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Deletion guard: the real path must still be inside the real OS temp root,
 * must be registered by this process with its owner token, and must still carry
 * the ownership marker written at creation. This refuses a replaced directory
 * (junction / reparse point / symlink swap) as well as an unowned one.
 */
function assertRemovableTempDir(targetDir) {
  const tempRoot = realPathOf(os.tmpdir());
  const resolved = realPathOf(targetDir);
  if (resolved === tempRoot || !isInsideDirectory(tempRoot, resolved)) {
    throw new Error(`Refusing to delete '${resolved}': it is not inside the OS temp directory '${tempRoot}'`);
  }
  const token = ownedTempDirs.get(resolved);
  if (!token) {
    throw new Error(`Refusing to delete '${resolved}': it was not created by this test run`);
  }
  const markerPath = path.join(resolved, OWNER_MARKER_NAME);
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    marker = null;
  }
  if (!marker || marker.kind !== OWNER_MARKER_KIND || marker.token !== token) {
    throw new Error(`Refusing to delete '${resolved}': the ownership marker is missing or does not match`);
  }
  return resolved;
}

function listOwnedTempDirs() {
  return [...ownedTempDirs.keys()];
}

function removeTempDir(tempDir) {
  const safeDir = assertRemovableTempDir(tempDir);
  if (fs.existsSync(safeDir)) {
    fs.rmSync(safeDir, { recursive: true, force: true });
  }
  ownedTempDirs.delete(safeDir);
  return true;
}

/** Creates a temp directory with a realpath and ownership marker. */
function createOwnedTempDir() {
  const created = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), EMBEDDED_TEMP_PREFIX)));
  const real = realPathOf(created);
  const tempRoot = realPathOf(os.tmpdir());
  if (real === tempRoot || !isInsideDirectory(tempRoot, real)) {
    try {
      fs.rmSync(created, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    throw new Error(`Refusing to use '${real}': it is not inside the OS temp directory '${tempRoot}'`);
  }
  const token = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(
    path.join(real, OWNER_MARKER_NAME),
    `${JSON.stringify({ kind: OWNER_MARKER_KIND, token, pid: process.pid, createdAt: new Date().toISOString() }, null, 2)}\n`
  );
  ownedTempDirs.set(real, token);
  return real;
}

async function removeTempDirWithRetry(tempDir, timeoutMs) {
  let lastError = null;
  const deadline = Date.now() + Math.min(timeoutMs, 10000);
  for (;;) {
    try {
      removeTempDir(tempDir);
      return true;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await delay(250);
  }
  throw lastError;
}

// ------------------------------------------------------------------ utilities

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function describeError(error) {
  if (error instanceof Error) return error.message;
  if (error === undefined) return "unknown error (rejected without a reason)";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function validatePositiveInteger(value, name) {
  if (value === undefined || value === null) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive finite integer (received ${JSON.stringify(value)})`);
  }
  return parsed;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(100);
  }
  return !isPidAlive(pid);
}

/**
 * Liveness of our own child. On Windows a child PID may still look alive after
 * the process exited because Node keeps the handle until it is reaped, so the
 * ChildProcess state is authoritative for our own child.
 */
function childProcessAlive(child) {
  if (child) {
    if (child.exitCode !== null && child.exitCode !== undefined) return false;
    if (child.signalCode !== null && child.signalCode !== undefined) return false;
  }
  const pid = child && child.pid;
  return pid ? isPidAlive(pid) : false;
}

async function forceKillProcessTree(pid, timeoutMs) {
  if (!pid || !isPidAlive(pid)) return true;
  await new Promise((resolve) => {
    const killer = spawn("taskkill", ["/pid", String(pid), "/f", "/t"], { windowsHide: true, stdio: "ignore" });
    killer.once("close", resolve);
    killer.once("error", resolve);
  });
  return waitForPidExit(pid, timeoutMs);
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: EMBEDDED_HOST, port: 0 }, () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => {
        if (!port) reject(new Error("Could not allocate a free loopback port"));
        else resolve(port);
      });
    });
  });
}

/** Runs a helper binary with a bounded lifetime; never rejects. */
function runCommand(file, args, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: describeError(error), spawnError: error, timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = 128 * 1024;
    child.stdout.on("data", (chunk) => {
      if (stdout.length < cap) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < cap) stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      forceKillProcessTree(child.pid, 5000).catch(() => {});
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + describeError(error), spawnError: error, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

// -------------------------------------------------------------- download/cache

function defaultCacheDir() {
  return path.resolve(__dirname, "..", "..", ".cache", "mysql");
}

async function downloadToFile(url, destination, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options.maxBytes || null;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`download exceeded ${timeoutMs} ms`)), timeoutMs);
  // A per-process partial name: two concurrent harnesses never write the same
  // file, and a failure never deletes another process's in-progress download.
  const partial = `${destination}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.part`;
  let handle = null;
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "follow" });
    if (!response.ok) {
      throw new Error(`GET ${url} failed with HTTP ${response.status}`);
    }
    const declared = Number.parseInt(response.headers.get("content-length") || "", 10);
    // fetch decodes a content-encoded response, so the declared length then
    // describes the wire bytes and cannot be compared with the written bytes.
    const encoded = Boolean(response.headers.get("content-encoding"));
    const declaredBytes = encoded ? null : declared;
    if (Number.isInteger(declaredBytes) && options.expectedBytes && declaredBytes !== options.expectedBytes) {
      throw new Error(`GET ${url} returned ${declaredBytes} bytes, expected ${options.expectedBytes}`);
    }
    if (Number.isInteger(declaredBytes) && maxBytes && declaredBytes > maxBytes) {
      throw new Error(`GET ${url} declared ${declaredBytes} bytes, above the ${maxBytes} byte limit`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    handle = fs.createWriteStream(partial);
    // Count every chunk and stop immediately when the limit is exceeded: a
    // chunked or compressed body without a Content-Length must never be able to
    // fill the disk before a post-hoc size check.
    let written = 0;
    async function* counted(source) {
      for await (const chunk of source) {
        if (shouldCancel()) {
          const cancelled = new Error(`download of ${url} was cancelled`);
          cancelled.cancelled = true;
          throw cancelled;
        }
        written += chunk.length;
        if (maxBytes && written > maxBytes) {
          const exceeded = new Error(`download of ${url} exceeded the ${maxBytes} byte limit`);
          exceeded.limitExceeded = true;
          throw exceeded;
        }
        yield chunk;
      }
    }
    await pipeline(Readable.fromWeb(response.body), counted, handle);
    const writtenBytes = fs.statSync(partial).size;
    if (Number.isInteger(declaredBytes) && writtenBytes !== declaredBytes) {
      throw new Error(`download of ${url} wrote ${writtenBytes} bytes but the server declared ${declaredBytes}`);
    }
    if (options.expectedBytes && writtenBytes !== options.expectedBytes) {
      throw new Error(`download of ${url} wrote ${writtenBytes} bytes, expected ${options.expectedBytes}`);
    }
    try {
      fs.renameSync(partial, destination);
      return { bytes: writtenBytes, contentLength: declaredBytes, reused: false };
    } catch (error) {
      // A concurrent prepare may have committed the same artifact first.
      if (fs.existsSync(destination)) {
        return { bytes: fs.statSync(destination).size, contentLength: declaredBytes, reused: true };
      }
      throw error;
    }
  } catch (error) {
    // Abort the request and destroy the stream so an unbounded/slow body stops
    // now instead of being drained into the file system.
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
    if (handle) {
      try {
        handle.destroy();
      } catch {
        /* ignore */
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (fs.existsSync(partial)) {
      try {
        fs.rmSync(partial, { force: true });
      } catch {
        /* our own partial only; a leftover is harmless and ignored */
      }
    }
  }
}

function fileDigest(filePath, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function fileMd5(filePath) {
  return fileDigest(filePath, "md5");
}

function fileSha256(filePath) {
  return fileDigest(filePath, "sha256");
}

function parseOfficialMd5(text) {
  const match = String(text).match(/\b([0-9a-fA-F]{32})\b/);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Cross-process guard for preparing the shared cache. Extraction and any
 * removal of a broken extracted tree happen only while this lock is held, so
 * two harnesses can never delete each other's work. A stale lock left by a
 * crashed process is broken after a bounded age.
 */
async function withExtractLock(cacheDir, timeoutMs, fn) {
  const lockPath = path.join(cacheDir, ".extract.lock");
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 15 * 60 * 1000) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {
        /* the lock disappeared; retry */
      }
      await delay(250);
    }
  }
  if (!acquired) {
    throw new Error(`could not acquire the cache extraction lock within ${timeoutMs} ms`);
  }
  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      /* best effort release */
    }
  }
}

/**
 * Reads the issuer fingerprint (subpacket 33) or key id (subpacket 16) out of a
 * detached OpenPGP signature. This records material, not verification.
 */
function parseSignatureIssuer(ascText) {
  try {
    const body = String(ascText)
      .replace(/-----BEGIN PGP SIGNATURE-----/, "")
      .replace(/-----END PGP SIGNATURE-----/, "")
      .replace(/\s+/g, "");
    const buffer = Buffer.from(body, "base64");
    let offset = 0;
    const header = buffer[offset++];
    if ((header & 0x80) === 0) return null;
    if ((header & 0x40) !== 0) return null; // new-format packets are not expected here
    const lengthType = header & 0x03;
    if (lengthType === 0) offset += 1;
    else if (lengthType === 1) offset += 2;
    else if (lengthType === 2) offset += 4;
    else return null;

    if (buffer[offset] !== 4) return null;
    const hashedLength = buffer.readUInt16BE(offset + 4);
    let cursor = offset + 6;
    const end = cursor + hashedLength;
    while (cursor < end) {
      const lengthByte = buffer[cursor++];
      let subLength;
      if (lengthByte < 192) subLength = lengthByte;
      else if (lengthByte < 255) {
        subLength = ((lengthByte - 192) << 8) + buffer[cursor++] + 192;
      } else {
        subLength = buffer.readUInt32BE(cursor);
        cursor += 4;
      }
      const type = buffer[cursor];
      const payload = buffer.subarray(cursor + 1, cursor + subLength);
      if (type === 33 && payload.length === 21) {
        return { fingerprint: payload.subarray(1).toString("hex").toUpperCase(), source: "issuer-fingerprint" };
      }
      if (type === 16 && payload.length === 8) {
        return { keyId: payload.toString("hex").toUpperCase(), source: "issuer-key-id" };
      }
      cursor += subLength;
    }
    return null;
  } catch {
    return null;
  }
}

async function commandAvailable(command, args = ["--version"]) {
  const result = await runCommand(command, args, { timeoutMs: 10000 });
  return !result.spawnError;
}

/**
 * Verifies the detached signature when gpg is available. A missing gpg or a
 * missing public key is reported as unverified; a bad signature fails.
 */
async function verifySignature(zipPath, ascPath) {
  if (!(await commandAvailable("gpg", ["--version"]))) {
    return { status: "not-available", detail: "gpg is not installed in this environment" };
  }
  const result = await runCommand("gpg", ["--status-fd", "1", "--verify", ascPath, zipPath], { timeoutMs: 60000 });
  if (result.code === 0) return { status: "verified" };
  if (/NO_PUBKEY/i.test(result.stdout) || /NO_PUBKEY/i.test(result.stderr)) {
    return { status: "unverified-no-public-key", detail: "the MySQL release public key is not in the local keyring" };
  }
  return {
    status: "failed",
    detail: `gpg rejected the signature (exit ${result.code}): ${(result.stderr || result.stdout).slice(0, 400)}`
  };
}

/**
 * Ensures the official MySQL archive is present, verified against the vendor
 * MD5 file, extracted, and returns the verification record.
 */
async function ensureMysqlBinaries(options = {}) {
  if (process.platform !== "win32") {
    throw new Error(
      `The MySQL harness prepares the official Windows ZIP and therefore requires win32 (detected ${process.platform})`
    );
  }
  const workspaceRoot = realPathOf(path.resolve(__dirname, "..", ".."));
  const cacheDir = realPathOf(options.cacheDir || defaultCacheDir());
  // The cache must live inside this workspace; an env-provided path must not be
  // able to point the harness at an arbitrary directory tree.
  if (!isInsideDirectory(workspaceRoot, cacheDir)) {
    throw new Error(`Refusing to use cache directory '${cacheDir}': it is outside the workspace '${workspaceRoot}'`);
  }
  const zipPath = path.join(cacheDir, MYSQL_ZIP_NAME);
  const md5Path = `${zipPath}.official.md5`;
  const ascPath = `${zipPath}.official.asc`;
  const extractedDir = path.join(cacheDir, MYSQL_EXTRACTED_DIR);
  const mysqldPath = path.join(extractedDir, "bin", "mysqld.exe");
  const log = typeof options.log === "function" ? options.log : () => {};
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const checkCancel = (phase) => {
    if (shouldCancel()) {
      const error = new Error(`embedded MySQL preparation cancelled before ${phase}`);
      error.cancelled = true;
      throw error;
    }
  };

  const downloadTimeoutMs =
    validatePositiveInteger(options.downloadTimeoutMs, "downloadTimeoutMs") || DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const extractTimeoutMs =
    validatePositiveInteger(options.extractTimeoutMs, "extractTimeoutMs") || DEFAULT_EXTRACT_TIMEOUT_MS;

  fs.mkdirSync(cacheDir, { recursive: true });

  checkCancel("download");
  if (!fs.existsSync(zipPath)) {
    log(`downloading ${MYSQL_DOWNLOAD_URL}`);
    await downloadToFile(MYSQL_DOWNLOAD_URL, zipPath, {
      timeoutMs: downloadTimeoutMs,
      expectedBytes: MYSQL_EXPECTED_BYTES,
      maxBytes: MYSQL_EXPECTED_BYTES,
      shouldCancel
    });
  }
  const zipBytes = fs.statSync(zipPath).size;
  if (zipBytes !== MYSQL_EXPECTED_BYTES) {
    throw new Error(`cached ${zipPath} is ${zipBytes} bytes, expected ${MYSQL_EXPECTED_BYTES}`);
  }

  if (!fs.existsSync(md5Path)) {
    await downloadToFile(MYSQL_MD5_URL, md5Path, { timeoutMs: 60000, maxBytes: 4096, shouldCancel });
  }
  if (!fs.existsSync(ascPath)) {
    await downloadToFile(MYSQL_ASC_URL, ascPath, { timeoutMs: 60000, maxBytes: 4096, shouldCancel });
  }

  const officialMd5 = parseOfficialMd5(fs.readFileSync(md5Path, "utf8"));
  if (!officialMd5) {
    throw new Error(`could not parse the vendor MD5 file at ${md5Path}`);
  }
  const localMd5 = await fileMd5(zipPath);
  if (localMd5 !== officialMd5) {
    throw new Error(
      `integrity mismatch for ${MYSQL_ZIP_NAME}: local md5 ${localMd5} does not match the vendor md5 ${officialMd5}`
    );
  }

  // Always recompute over the artifact that is actually on disk right now; a
  // stored sidecar is not evidence for the current file.
  const sha256 = await fileSha256(zipPath);
  checkCancel("signature record");

  const ascText = fs.readFileSync(ascPath, "utf8");
  const signature = {
    url: MYSQL_ASC_URL,
    sha256: crypto.createHash("sha256").update(ascText).digest("hex"),
    issuer: parseSignatureIssuer(ascText),
    ...(await verifySignature(zipPath, ascPath))
  };
  if (signature.status === "failed") {
    throw new Error(`vendor signature verification failed: ${signature.detail}`);
  }

  if (!fs.existsSync(mysqldPath)) {
    log(`extracting ${MYSQL_ZIP_NAME}`);
    checkCancel("extract");
    await withExtractLock(cacheDir, extractTimeoutMs, async () => {
      // Another process may have finished while we waited for the lock.
      if (fs.existsSync(mysqldPath)) return;

      const listing = await runCommand("tar", ["-tf", zipPath], { timeoutMs: extractTimeoutMs });
      if (listing.timedOut) throw new Error(`listing ${MYSQL_ZIP_NAME} exceeded ${extractTimeoutMs} ms`);
      if (listing.code !== 0) {
        throw new Error(`listing ${MYSQL_ZIP_NAME} failed (exit ${listing.code})`);
      }
      const unsafeEntry = listing.stdout
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find(
          (entry) =>
            entry.length > 0 &&
            (entry.startsWith("/") ||
              entry.startsWith("\\") ||
              /^[A-Za-z]:/.test(entry) ||
              entry.split(/[\\/]/).some((part) => part === ".."))
        );
      if (unsafeEntry) {
        throw new Error(`refusing to extract ${MYSQL_ZIP_NAME}: unsafe archive entry '${unsafeEntry}'`);
      }

      // Extract into a private staging directory and commit atomically, so two
      // harnesses can never extract over or delete each other's tree.
      const staging = path.join(cacheDir, `.extract-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
      fs.mkdirSync(staging, { recursive: true });
      try {
        const result = await runCommand("tar", ["-xf", zipPath, "-C", staging], { timeoutMs: extractTimeoutMs });
        if (result.timedOut) throw new Error(`extracting ${MYSQL_ZIP_NAME} exceeded ${extractTimeoutMs} ms`);
        if (result.code !== 0) throw new Error(`extracting ${MYSQL_ZIP_NAME} failed (exit ${result.code})`);

        const stagedDir = path.join(staging, MYSQL_EXTRACTED_DIR);
        if (!fs.existsSync(path.join(stagedDir, "bin", "mysqld.exe"))) {
          throw new Error(`extraction finished but ${MYSQL_EXTRACTED_DIR}\\bin\\mysqld.exe is missing`);
        }
        if (fs.existsSync(extractedDir)) {
          if (fs.existsSync(mysqldPath)) return; // a valid tree won the race
          // Broken leftover: only removed while holding the lock.
          fs.rmSync(extractedDir, { recursive: true, force: true });
        }
        fs.renameSync(stagedDir, extractedDir);
      } finally {
        try {
          fs.rmSync(staging, { recursive: true, force: true });
        } catch {
          /* our own staging directory only */
        }
      }
    });
    if (!fs.existsSync(mysqldPath)) {
      throw new Error(`extraction finished but ${mysqldPath} is missing`);
    }
  }

  // The extracted server must still resolve inside the cache directory.
  const realMysqld = realPathOf(mysqldPath);
  if (!isInsideDirectory(realPathOf(cacheDir), realMysqld)) {
    throw new Error(`Refusing to use '${realMysqld}': it resolves outside the cache directory`);
  }

  return {
    cacheDir,
    zipPath,
    zipBytes,
    zipMd5: localMd5,
    officialMd5,
    zipSha256: sha256,
    signature,
    mysqldPath: realMysqld,
    baseDir: extractedDir,
    sourceUrl: MYSQL_DOWNLOAD_URL,
    md5Url: MYSQL_MD5_URL,
    version: MYSQL_VERSION
  };
}

/** MySQL treats a backslash as an escape character inside option values. */
function toOptionPath(target) {
  return path.resolve(target).replace(/\\/g, "/");
}

// --------------------------------------------------------------- ownership

/**
 * Owned processes: MySQL binaries whose command line references this run's
 * unique temporary directory. Enumeration failures are propagated, because an
 * unknown process state must never look like a clean machine.
 */
async function findOwnedProcessIds(tempDir) {
  if (!tempDir) return [];
  const marker = path.resolve(tempDir).toLowerCase();
  if (process.platform !== "win32") return [];
  const escaped = marker.replace(/'/g, "''");
  const script =
    "Get-CimInstance Win32_Process " +
    "-Filter \"Name='mysqld.exe' or Name='mysqladmin.exe' or Name='mysql.exe'\" " +
    `| Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains('${escaped}') } ` +
    "| Select-Object -ExpandProperty ProcessId";
  const result = await runCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeoutMs: 30000
  });
  if (result.spawnError || result.code !== 0) {
    throw new Error(`could not enumerate owned MySQL processes: ${(result.stderr || "unknown error").slice(0, 300)}`);
  }
  return result.stdout
    .split(/\r?\n/)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((value) => Number.isInteger(value) && value > 0);
}

async function terminateOwnedProcesses(tempDir, timeoutMs) {
  let remaining = await findOwnedProcessIds(tempDir);
  if (remaining.length === 0) return [];
  for (const processId of remaining) {
    try {
      await forceKillProcessTree(processId, timeoutMs);
    } catch {
      /* verified again below */
    }
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    remaining = await findOwnedProcessIds(tempDir);
    if (remaining.length === 0) return [];
    if (Date.now() >= deadline) return remaining;
    await delay(200);
  }
}

// ------------------------------------------------------------------ lifecycle

function makeCancellationError(phase) {
  const error = new Error(`embedded MySQL startup cancelled before ${phase}`);
  error.cancelled = true;
  return error;
}

function assertSafeIdentifier(value, name) {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value)) {
    throw new Error(`${name} must be a plain identifier (received ${JSON.stringify(value)})`);
  }
  return value;
}

function quoteLiteral(value) {
  const { escape } = require("mysql2");
  return escape(String(value));
}

/**
 * Stable, leak-free stage error. The driver message is deliberately dropped:
 * it can echo SQL, literals or credentials. Only a phase, a category and the
 * driver's stable code / SQLSTATE are kept.
 */
function stageError(phase, category, error) {
  const code = (error && (error.code || error.errno)) || null;
  const sqlState = (error && error.sqlState) || null;
  const result = new Error(
    `embedded MySQL ${phase} failed (${category}${code ? `, code ${code}` : ""}${sqlState ? `, sqlstate ${sqlState}` : ""})`
  );
  result.phase = phase;
  result.category = category;
  result.code = code;
  result.sqlState = sqlState;
  result.stageFailure = true;
  return result;
}

/** Removes generated secrets and connection URLs from any evidence text. */
function sanitizeEvidence(text, secrets = []) {
  let out = String(text == null ? "" : text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out.replace(/mysql:\/\/[^\s'"]+/gi, "mysql://[redacted]");
}

/**
 * Starts a real MySQL server from the official ZIP.
 *
 * The returned handle owns the server and its temporary directory; callers must
 * await handle.stop(). Anything that fails before the handle is returned is
 * cleaned up here, so no data directory or server process is left behind.
 *
 * Test hooks: options.onTempDirCreated(tempDir), options.shouldCancel(),
 * options.port, options.cacheDir, options.probe.
 */
async function startEmbeddedMysql(options = {}) {
  const user = assertSafeIdentifier(options.user || EMBEDDED_DEFAULT_USER, "user");
  const database = assertSafeIdentifier(options.database || EMBEDDED_DEFAULT_DATABASE, "database");
  const host = EMBEDDED_HOST;
  const port = options.port || (await getFreeLoopbackPort());
  const password = crypto.randomBytes(24).toString("base64url");
  const rootPassword = crypto.randomBytes(24).toString("base64url");

  const startupTimeoutMs =
    validatePositiveInteger(options.startupTimeoutMs, "startupTimeoutMs") || DEFAULT_STARTUP_TIMEOUT_MS;
  const initTimeoutMs = validatePositiveInteger(options.initTimeoutMs, "initTimeoutMs") || DEFAULT_INIT_TIMEOUT_MS;
  const probeTimeoutMs = validatePositiveInteger(options.probeTimeoutMs, "probeTimeoutMs") || DEFAULT_PROBE_TIMEOUT_MS;
  const queryTimeoutMs =
    validatePositiveInteger(options.queryTimeoutMs, "queryTimeoutMs") || DEFAULT_QUERY_TIMEOUT_MS;
  const cleanupTimeoutMs =
    validatePositiveInteger(options.cleanupTimeoutMs, "cleanupTimeoutMs") || DEFAULT_CLEANUP_TIMEOUT_MS;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const beforeStop = typeof options.beforeStop === "function" ? options.beforeStop : null;
  // Controlled factory (dev harness hook): tests inject a fake connection whose
  // connect / query / end never settles to prove the client-side deadlines
  // destroy it instead of hanging.
  const connectionFactory =
    typeof options.connectionFactory === "function"
      ? options.connectionFactory
      : ({ phase, ...config }) => {
          void phase;
          return require("mysql2/promise").createConnection(config);
        };

  let aborted = false;

  let binaries;
  try {
    binaries = await ensureMysqlBinaries(options);
  } catch (error) {
    // A cancellation or failure during preparation leaves nothing behind; keep
    // the same failure shape callers already handle.
    if (error && error.cancelled) error.tempDirRemoved = true;
    throw error;
  }
  const binDir = path.dirname(binaries.mysqldPath);

  const logLines = [];
  const log = (message) => {
    logLines.push(String(message));
    if (logLines.length > 400) logLines.shift();
  };

  let tempDir = null;
  let child = null;
  let stopped = false;
  let inFlightStop = null;
  let gracefulShutdown = false;
  let forcedKill = false;

  let deadlineTimer = null;
  let currentPhase = "prepare";
  const deadlinePromise = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => {
      const error = new Error(`embedded MySQL startup exceeded its ${startupTimeoutMs} ms deadline during ${currentPhase}`);
      error.startupTimeout = true;
      reject(error);
    }, startupTimeoutMs);
  });
  deadlinePromise.catch(() => {});
  const clearDeadline = () => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };
  const runPhase = (phase, run) => {
    currentPhase = phase;
    return Promise.race([Promise.resolve().then(run), deadlinePromise]);
  };
  const checkCancel = (phase) => {
    if (shouldCancel()) throw makeCancellationError(phase);
  };
  const assertLive = (phase) => {
    if (aborted) throw stageError(phase, "aborted", null);
    checkCancel(phase);
  };

  // Every mysql2 operation gets a real client-side deadline. connectTimeout
  // only covers the handshake; a black-holed query or end() would otherwise wait
  // until the parent test times out.
  async function connectWithDeadline(userName, userPassword, db, phase) {
    const pending = Promise.resolve().then(() =>
      connectionFactory({
        host,
        port,
        user: userName,
        password: userPassword,
        ...(db ? { database: db } : {}),
        connectTimeout: probeTimeoutMs,
        enableKeepAlive: false,
        multipleStatements: false,
        phase
      })
    );
    try {
      return await withTimeout(pending, probeTimeoutMs, `${phase} connect exceeded ${probeTimeoutMs} ms`);
    } catch (error) {
      // Only on failure: a connection that arrives after our deadline is
      // destroyed instead of leaking. Attaching this eagerly would destroy a
      // connection that actually succeeded.
      pending
        .then((late) => {
          try {
            late.destroy();
          } catch {
            /* ignore */
          }
        })
        .catch(() => {});
      throw stageError(phase, "connect", error);
    }
  }

  async function queryWithDeadline(connection, sql, values, phase) {
    try {
      return await withTimeout(
        connection.query(sql, values),
        queryTimeoutMs,
        `${phase} query exceeded ${queryTimeoutMs} ms`
      );
    } catch (error) {
      // A timed-out query leaves the connection in an unknown state.
      try {
        connection.destroy();
      } catch {
        /* ignore */
      }
      throw stageError(phase, "query", error);
    }
  }

  async function endQuietly(connection) {
    if (!connection) return;
    try {
      await withTimeout(connection.end(), Math.min(queryTimeoutMs, 5000), "connection end exceeded its deadline");
    } catch {
      try {
        connection.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  const pid = () => (child && child.pid ? child.pid : null);

  async function waitForChildExit(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!childProcessAlive(child)) return true;
      await delay(100);
    }
    return !childProcessAlive(child);
  }

  /** Normal shutdown: SHUTDOWN statement, then mysqladmin, both over loopback. */
  async function requestGracefulShutdown() {
    let connection = null;
    try {
      connection = await connectWithDeadline("root", rootPassword, undefined, "shutdown");
      try {
        await queryWithDeadline(connection, "SHUTDOWN", undefined, "shutdown");
      } catch (error) {
        // The server normally drops the connection while shutting down.
        if (!(await waitForChildExit(2000))) throw error;
      }
    } catch (error) {
      if (await waitForChildExit(2000)) return;
      const admin = await runCommand(
        path.join(binDir, "mysqladmin.exe"),
        ["--protocol=tcp", `--host=${host}`, `--port=${port}`, "--user=root", "shutdown"],
        { timeoutMs: Math.min(cleanupTimeoutMs, 15000), env: { ...process.env, MYSQL_PWD: rootPassword } }
      );
      if (admin.spawnError || admin.code !== 0) {
        throw new Error(
          `graceful shutdown failed (${error && error.category ? error.category : "unknown"}); mysqladmin exit ${admin.code}`
        );
      }
    } finally {
      await endQuietly(connection);
    }
  }

  async function performStop() {
    let failure = null;
    const serverPid = pid();
    aborted = true;
    if (beforeStop) {
      beforeStop();
    }

    if (childProcessAlive(child)) {
      try {
        await withTimeout(
          requestGracefulShutdown(),
          cleanupTimeoutMs,
          `embedded MySQL shutdown did not settle within ${cleanupTimeoutMs} ms`
        );
      } catch (error) {
        failure = error;
      }
      if (await waitForChildExit(Math.min(cleanupTimeoutMs, 20000))) {
        gracefulShutdown = true;
      } else if (serverPid) {
        try {
          const killed = await forceKillProcessTree(serverPid, cleanupTimeoutMs);
          forcedKill = true;
          if (!killed && childProcessAlive(child)) {
            failure =
              failure ||
              new Error(`embedded MySQL process ${serverPid} could not be terminated: ${describeError(failure || "unknown error")}`);
          }
        } catch (error) {
          failure =
            failure ||
            new Error(
              `embedded MySQL process ${serverPid} could not be terminated (${error && error.code ? error.code : "unknown"})`
            );
        }
      }
    }

    if (childProcessAlive(child)) {
      // Keep the data directory and its ownership for a retry; never report success.
      throw failure || new Error(`refusing to delete data directory: process ${serverPid} is still running`);
    }

    // Ownership proof: no MySQL binary may still reference this run's directory.
    let remaining;
    try {
      remaining = await terminateOwnedProcesses(tempDir, cleanupTimeoutMs);
    } catch (error) {
      throw failure || error;
    }
    if (remaining.length > 0) {
      throw (
        failure ||
        new Error(`refusing to delete data directory: ${remaining.length} owned process(es) still reference ${tempDir}`)
      );
    }

    let removed = false;
    try {
      removed = tempDir ? await removeTempDirWithRetry(tempDir, cleanupTimeoutMs) : true;
    } catch (error) {
      failure = failure || error;
    }
    if (failure) throw failure;

    stopped = true;
    child = null;
    return { removed, graceful: gracefulShutdown, forcedKill };
  }

  /** Idempotent teardown; a failed attempt is not cached and can be retried. */
  const stop = () => {
    if (stopped) return Promise.resolve({ removed: true, graceful: gracefulShutdown, forcedKill });
    if (inFlightStop) return inFlightStop;
    inFlightStop = performStop().finally(() => {
      inFlightStop = null;
    });
    return inFlightStop;
  };

  try {
    checkCancel("prepare");
    tempDir = createOwnedTempDir();
    if (typeof options.onTempDirCreated === "function") options.onTempDirCreated(tempDir);

    const dataDir = path.join(tempDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const filesDir = path.join(tempDir, "files");
    fs.mkdirSync(filesDir, { recursive: true });
    const baseDir = binaries.baseDir;
    const optionBase = toOptionPath(baseDir);
    const optionData = toOptionPath(dataDir);

    checkCancel("initialize");
    const initResult = await runPhase("initialize", () =>
      runCommand(
        binaries.mysqldPath,
        [
          "--no-defaults",
          "--initialize-insecure",
          `--basedir=${optionBase}`,
          `--datadir=${optionData}`,
          "--mysqlx=0",
          "--log-error-verbosity=2"
        ],
        { timeoutMs: initTimeoutMs, cwd: baseDir }
      )
    );
    if (initResult.timedOut) {
      log(sanitizeEvidence((initResult.stderr || initResult.stdout || "").slice(-2000), [password, rootPassword]));
      throw new Error(`mysqld --initialize-insecure exceeded ${initTimeoutMs} ms`);
    }
    if (initResult.code !== 0) {
      log(sanitizeEvidence((initResult.stderr || initResult.stdout || "").slice(-2000), [password, rootPassword]));
      throw new Error(
        `mysqld --initialize-insecure failed (exit ${initResult.code}); see the server log tail`
      );
    }
    checkCancel("server start");
    const serverArgs = [
      "--no-defaults",
      `--basedir=${optionBase}`,
      `--datadir=${optionData}`,
      `--port=${port}`,
      `--bind-address=${host}`,
      "--mysqlx=0",
      `--pid-file=${toOptionPath(path.join(tempDir, "mysqld.pid"))}`,
      "--console",
      "--log-error-verbosity=2",
      `--secure-file-priv=${toOptionPath(filesDir)}`,
      "--local-infile=0",
      "--max-connections=64",
      "--character-set-server=utf8mb4"
    ];
    child = await runPhase("server start", async () => {
      const spawned = spawn(binaries.mysqldPath, serverArgs, {
        cwd: baseDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env }
      });
      spawned.stdout.on("data", (chunk) => log(chunk.toString("utf8")));
      spawned.stderr.on("data", (chunk) => log(chunk.toString("utf8")));
      spawned.once("error", (error) => log(`spawn error: ${describeError(error)}`));
      return spawned;
    });

    checkCancel("readiness probe");
    let root = null;
    const waitDeadline = Date.now() + startupTimeoutMs;
    let lastError = null;
    while (Date.now() < waitDeadline) {
      assertLive("readiness probe");
      if (!childProcessAlive(child)) {
        throw new Error(`mysqld exited during startup with code ${child.exitCode}`);
      }
      try {
        root = await connectWithDeadline("root", "", undefined, "readiness probe");
        break;
      } catch (error) {
        lastError = error;
        await delay(500);
      }
    }
    if (!root) {
      throw stageError("readiness probe", "timeout", lastError);
    }

    try {
      assertLive("bootstrap");
      await queryWithDeadline(
        root,
        `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
        , undefined,
        "bootstrap"
      );
      for (const accountHost of ["127.0.0.1", "localhost"]) {
        await queryWithDeadline(
          root,
          `CREATE USER IF NOT EXISTS '${user}'@'${accountHost}' IDENTIFIED BY ${quoteLiteral(password)}`,
          undefined,
          "bootstrap"
        );
        await queryWithDeadline(
          root,
          `GRANT ALL PRIVILEGES ON \`${database}\`.* TO '${user}'@'${accountHost}'`,
          undefined,
          "bootstrap"
        );
      }
      await queryWithDeadline(
        root,
        `ALTER USER 'root'@'localhost' IDENTIFIED BY ${quoteLiteral(rootPassword)}`,
        undefined,
        "bootstrap"
      );
      await queryWithDeadline(root, "FLUSH PRIVILEGES", undefined, "bootstrap");
    } finally {
      await endQuietly(root);
    }

    checkCancel("version probe");
    const url = buildMysqlUrl({ user, password, host, port, database });
    const probe =
      options.probe ||
      (async () => {
        const connection = await connectWithDeadline(user, password, database, "version probe");
        try {
          const [rows] = await queryWithDeadline(
            connection,
            "SELECT VERSION() AS version, @@version_comment AS version_comment, @@port AS port, " +
              "@@bind_address AS bind_address, @@datadir AS datadir, CURRENT_USER() AS current_user_name",
            undefined,
            "version probe"
          );
          const [databases] = await queryWithDeadline(connection, "SHOW DATABASES", undefined, "version probe");
          await queryWithDeadline(
            connection,
            "CREATE TABLE IF NOT EXISTS harness_probe (id INT PRIMARY KEY, note VARCHAR(32))",
            undefined,
            "version probe"
          );
          await queryWithDeadline(
            connection,
            "INSERT INTO harness_probe (id, note) VALUES (1, 'ok')",
            undefined,
            "version probe"
          );
          const [probeRows] = await queryWithDeadline(
            connection,
            "SELECT note FROM harness_probe WHERE id = 1",
            undefined,
            "version probe"
          );
          await queryWithDeadline(connection, "DROP TABLE harness_probe", undefined, "version probe");
          return {
            version: rows[0].version,
            versionComment: rows[0].version_comment,
            port: rows[0].port,
            bindAddress: rows[0].bind_address,
            dataDir: rows[0].datadir,
            currentUser: rows[0].current_user_name,
            databases: databases.map((row) => Object.values(row)[0]),
            probeValue: probeRows[0].note
          };
        } finally {
          await endQuietly(connection);
        }
      });

    const runProbe = async () => {
      let timer = null;
      const probeLimitError = new Error(`embedded MySQL version probe exceeded its ${probeTimeoutMs} ms probe limit`);
      probeLimitError.probeTimeout = true;
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(probeLimitError), probeTimeoutMs);
      });
      try {
        return await Promise.race([
          Promise.resolve()
            .then(() => probe({ url, host, port, user, password, database }))
            .catch((error) => {
              // A probe failure is not necessarily a timeout; keep the
              // distinction so callers can tell them apart.
              const failure = stageError("version probe", "probe", error);
              failure.probeFailed = true;
              throw failure;
            }),
          limit
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const probeResult = await runPhase("version probe", runProbe);
    checkCancel("handoff");
    clearDeadline();

    if (probeResult.port !== undefined && Number(probeResult.port) !== port) {
      throw new Error(`probe reported port ${probeResult.port}, expected ${port}`);
    }

    return {
      kind: "embedded",
      url,
      redactedUrl: redactMysqlUrl(url),
      host,
      port,
      pid: pid(),
      user,
      database,
      version: probeResult.version,
      versionComment: probeResult.versionComment,
      bindAddress: probeResult.bindAddress,
      dataDir: probeResult.dataDir,
      currentUser: probeResult.currentUser,
      databases: probeResult.databases,
      tempDir,
      baseDir,
      binaries,
      logLines,
      stop
    };
  } catch (error) {
    clearDeadline();
    let cleanupError = null;
    let tempDirRemoved = false;
    const serverPid = pid();
    try {
      await stop();
      tempDirRemoved = Boolean(tempDir) && !fs.existsSync(tempDir);
    } catch (stopError) {
      cleanupError = stopError;
    }

    const tail = sanitizeEvidence(logLines.slice(-20).join("").trim(), [password, rootPassword]);
    const details = [
      `embedded MySQL startup failed: ${sanitizeEvidence(describeError(error), [password, rootPassword])}`,
      cleanupError
        ? `cleanup also failed: ${sanitizeEvidence(describeError(cleanupError), [password, rootPassword])}`
        : null,
      tail ? `--- server log tail ---\n${tail}` : null
    ]
      .filter(Boolean)
      .join("\n");

    const failure = new Error(details);
    failure.tempDir = tempDir;
    failure.tempDirRemoved = !tempDir || tempDirRemoved;
    failure.serverPid = serverPid;
    failure.cancelled = Boolean(error && error.cancelled);
    failure.startupTimeout = Boolean(error && error.startupTimeout);
    failure.probeTimeout = Boolean(error && error.probeTimeout);
    failure.probeFailed = Boolean(error && error.probeFailed);
    failure.cause = error;
    throw failure;
  }
}

module.exports = {
  TEST_MYSQL_URL_ENV,
  TEST_MYSQL_VERSION_ENV,
  TEST_MYSQL_HARNESS_ENV,
  MYSQL_VERSION,
  MYSQL_DOWNLOAD_URL,
  MYSQL_MD5_URL,
  MYSQL_ASC_URL,
  MYSQL_EXPECTED_BYTES,
  EMBEDDED_DEFAULT_USER,
  EMBEDDED_DEFAULT_DATABASE,
  OWNER_MARKER_NAME,
  createOwnedTempDir,
  assertRemovableTempDir,
  buildMysqlUrl,
  childProcessAlive,
  defaultCacheDir,
  describeError,
  downloadToFile,
  ensureMysqlBinaries,
  findOwnedProcessIds,
  forceKillProcessTree,
  getFreeLoopbackPort,
  isInsideDirectory,
  isPidAlive,
  listOwnedTempDirs,
  parseMysqlUrl,
  parseOfficialMd5,
  parseSignatureIssuer,
  redactMysqlUrl,
  removeTempDir,
  runCommand,
  sanitizeEvidence,
  stageError,
  startEmbeddedMysql
};
