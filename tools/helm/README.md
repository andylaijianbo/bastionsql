# Pinned Helm binary

Downloads the real `helm` release for this platform into `bin/`, after verifying
the release's published sha256 for that exact asset. Used by
`tests/deploy/helm-render.test.js`.

- Version: `3.16.4`
- Assets pinned: linux/darwin/windows × amd64/arm64, each with its own sha256
  (`HELM_ASSETS` in `install.js`)
- Install: `node tools/helm/install.js`
- Binary: `tools/helm/bin/helm` (or `helm.exe`), git-ignored
- Nothing is installed globally and nothing on `PATH` is used: the tests invoke
  the binary by absolute path, so another Helm on the machine cannot change the
  result.

## Why a binary and not a JavaScript re-render

`helm lint` and `helm template` are the checks that matter: they run the chart's
own templates through the real Go template engine and the real chart loader. A
JavaScript re-render would be a second implementation of the thing being tested.
`tests/deploy/helm-chart.test.js` still checks the chart sources, so the
invariants hold where the binary is not installed; `helm-render.test.js` is what
proves the chart actually renders.

## Provenance, and its limit

The sha256 values come from
`https://get.helm.sh/helm-v3.16.4-<os>-<arch>.<ext>.sha256sum`, fetched over
HTTPS from the release host. That proves the download was not corrupted or
replaced in transit. It does **not** prove the release itself was not tampered
with; that needs the release's GPG signature (`.asc`, verified against the Helm
signing key). That verification is **not** performed here: the authoring
environment could not reach the signature and had no signing keys imported. This
README says so rather than implying the release is signature-verified.

## CI

```
node tools/helm/install.js
```

The `unit` and `container` jobs both run it before the deployment suites.
