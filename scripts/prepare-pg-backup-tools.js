#!/usr/bin/env node
"use strict";

/**
 * Prepares the official PostgreSQL backup tools (pg_dump / pg_restore) into the
 * ignored workspace cache and prints the verification record.
 *
 *   node scripts/prepare-pg-backup-tools.js
 *
 * No installer, no Windows service, no PATH change. The archive is downloaded
 * over the official HTTPS URL, the LOCAL sha256 is recomputed from the file on
 * disk, and the record states explicitly whether a vendor checksum/signature was
 * available (EDB publishes none next to this artifact).
 */

const {
  TOOL_ARCHIVE,
  TOOL_BYTES,
  TOOL_CHECKSUM_URL,
  TOOL_RELEASE,
  TOOL_URL,
  defaultCacheDir,
  preparePgBackupTools,
  assertToolMajor,
  toolVersions
} = require("./lib/pg-backup-tools");

async function main() {
  const tools = await preparePgBackupTools({
    log: (message) => console.log(`[pg-backup-tools] ${message}`)
  });
  const versions = await toolVersions(tools);
  assertToolMajor(versions, tools.expectedMajor);
  console.log(
    [
      `[pg-backup-tools] source            ${TOOL_URL}`,
      `[pg-backup-tools] archive           ${TOOL_ARCHIVE} (${tools.bytes} bytes, expected ${TOOL_BYTES})`,
      `[pg-backup-tools] local sha256      ${tools.sha256}`,
      `[pg-backup-tools] vendor checksum   ${
        tools.vendorChecksum.available
          ? tools.vendorChecksum.value
          : `not published at ${TOOL_CHECKSUM_URL} (HTTP ${tools.vendorChecksum.status}); only the local digest above is evidence`
      }`,
      `[pg-backup-tools] release           ${TOOL_RELEASE} (major ${tools.expectedMajor})`,
      `[pg-backup-tools] cache             ${defaultCacheDir()}`,
      `[pg-backup-tools] ${versions.pgDump}`,
      `[pg-backup-tools] ${versions.pgRestore}`
    ].join("\n")
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[pg-backup-tools] ${error && error.message ? error.message : error}`);
    process.exitCode = 1;
  });
}
