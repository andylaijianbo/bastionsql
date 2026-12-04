# ADR-0034: Versioned Key Provider with an Explicit Rotation Boundary

## Context

Secret encryption today lives in `src/server/store/crypto.js`: one key derived
from a single value, and a `enc:iv:tag:ciphertext` envelope that carries no key
version. ADR-0025 and review 07 require a key provider that can read old
versions while writing a new active version, so a rotation can re-encrypt
existing secrets without downtime. The key must never be guessed and a failed
decrypt must never silently become a plaintext value.

The independent module `src/server/operations/key-ring.js` prepares this. It is
wired into the store through `src/server/store/key-ring-crypto.js`, the CLI
(`dataapi keys status|rotate`) and `POST /manage/keys/rotate`; the batch rotation
and its concurrency boundary are recorded in R207-14.

Since then the remaining gap is where the material itself comes from. A
deployment that must hold its master keys in a secret manager has no way to say
so, and the two origins that exist (environment variables, a file) are not
expressible as one agreed contract.

## Decision

1. **The key ring is instance-scoped and explicit.** `createKeyRing({ keys,
   activeVersion, legacyVersion })` receives its key material from the caller;
   it never reads `process.env` and never falls back to a development key.
   `activeVersion` must exist, unknown option keys are rejected, and the key map
   is copied so later mutation of the caller's object cannot change behaviour.

2. **The envelope binds the version into the ciphertext.** The versioned
   envelope is `kv1:<version>:<iv-hex>:<tag-hex>:<ciphertext-hex>` with AES-256-
   GCM and the string `kv1:<version>` as additional authenticated data. Moving a
   ciphertext to another version label fails authentication. IV, tag, and
   ciphertext lengths and encodings are validated strictly; the key is never
   echoed in an error, and unknown versions, malformed envelopes, and
   authentication failures fail with stable codes.

3. **Every value that encrypts can be decrypted.** The plaintext is bounded by
   its UTF-8 byte length before encryption so the resulting envelope always
   stays inside the envelope limit. A plaintext that is too large is rejected at
   `encrypt`, rather than producing a value this instance could not read back.

4. **The legacy format needs an explicit mapping.** A legacy
   `enc:iv:tag:ciphertext` envelope is decrypted only when the caller declares
   `legacyVersion`; otherwise it fails with `KEY_LEGACY_UNCONFIGURED`. No key is
   guessed and no failure becomes a plaintext value.

5. **Plaintext is rejected by default.** `decrypt` refuses a value that is not
   an envelope unless the caller passes `{ allowPlaintext: true }` for an
   explicit migration. Production reads therefore fail closed.

6. **Re-encryption is a pure function.** `reencrypt(envelope)` decrypts with
   whatever configured version produced the value and encrypts again with the
   active version, which is how old and new keys are mixed during a rotation.
   The module does not run a batch job and does not claim a rotation is complete.

7. **Key material is never exposed.** The returned object offers versions,
   fingerprints, encrypt/decrypt/re-encrypt, and inspection only. There is no
   accessor that returns a raw key, and two rings with different keys cannot read
   each other's envelopes.

8. **Where the material comes from is one interface, not a special case.**
   `src/server/operations/master-key-source.js` is the single place that turns
   configuration into material, behind a contract a remote secret manager can
   implement: `name`, `describe() -> facts`, `load({versions}) -> material`,
   optional `loadSync`, `shutdown()`. Two sources ship and are the defaults:
   `env` (one environment variable per version — the behaviour above) and `file`
   (one JSON document mapping version to material, read on every load so a
   rewrite is picked up). `secrets.keyRing.source` selects one, and the two
   origins cannot be mixed: a configuration that names both is a startup error,
   because "which key did this deployment use" must have exactly one answer.

9. **The remote source is an extension point, not an implementation.**
   `createExternalKeySource` requires a real `load`; a source that is configured
   but could never produce material is impossible by construction. Reaching a
   KMS/Vault needs network access, credentials and a trust decision that belongs
   to the operator, so no adapter ships here. Because a remote load is
   asynchronous and store construction is not, the caller resolves the material
   once before startup and passes it in (`options.masterKeyMaterial` plus the
   source's facts); the sync path refuses an asynchronous-only source with that
   instruction rather than silently reading nothing.

10. **Facts, never material, on every surface.** `describe()` returns a source
    name and whether it is remote, and whatever facts an adapter declares; a
    store's `describeKeys()` adds that to the versions it already reported. No
    path returns key material, and a failure message names the missing variable
    or file and version — never a value.

## Consequences

- The store integration and the batch rotation command are in place; the
  rotation's concurrency boundary (the snapshot compare and conditional
  re-encrypt) is R207-14, and `tests/cli/keys-rotation.test.js` is the drill.
- Removing an old key version before re-encryption completes will make the old
  envelopes unreadable; the operator must verify the full re-encryption before
  the old version is dropped, which is why the rotation reports what it could
  not re-encrypt instead of discarding the row.
- A KMS/Vault adapter still does not ship. What ships is the contract it
  implements, the two local implementations, and a configuration selection that
  fails loudly on an unregistered name — so an operator who expects a remote
  source learns at startup that this build does not have one.
- A file-sourced ring is read on every load: rewriting the file is how a
  rotation changes the material, and a file that is unreadable or incomplete at
  that moment is a startup failure rather than a silent empty key.
