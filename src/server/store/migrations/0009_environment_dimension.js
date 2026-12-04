"use strict";

// Migration 0009: environment as a first-class dimension (review-06 §1).
//
//   * `activations` records which environment the activation moved.
//   * every existing API's single active pointer becomes its PROD pointer in
//     `data.activeReleases`, which is the documented legacy migration: old data
//     is prod and never silently resolves for dev/test.
//
// Releases keep their environment inside `data`, so no column is needed and no
// immutable release row is rewritten by this migration.

const NAME = "environment-dimension";

function qualify(schema, table) {
  return `"${schema}"."${table}"`;
}

async function up(client, context) {
  const activations = qualify(context.schema, "activations");
  const apis = qualify(context.schema, "apis");
  const datasources = qualify(context.schema, "datasources");
  const invocations = qualify(context.schema, "invocations");
  await client.query(`
    ALTER TABLE ${activations} ADD COLUMN IF NOT EXISTS environment text DEFAULT 'prod';
    UPDATE ${activations} SET environment = 'prod' WHERE environment IS NULL;
    ALTER TABLE ${datasources} ADD COLUMN IF NOT EXISTS environment text DEFAULT 'prod';
    UPDATE ${datasources} SET environment = 'prod' WHERE environment IS NULL;
    ALTER TABLE ${invocations} ADD COLUMN IF NOT EXISTS environment text DEFAULT 'prod';
    UPDATE ${invocations} SET environment = 'prod' WHERE environment IS NULL;
    UPDATE ${apis}
       SET data = jsonb_set(
             COALESCE(data, '{}'::jsonb),
             '{activeReleases}',
             jsonb_build_object('prod', active_release_no)
           )
     WHERE active_release_no IS NOT NULL
       AND (data -> 'activeReleases') IS NULL;
  `);
}

module.exports = { version: 9, name: NAME, up };
