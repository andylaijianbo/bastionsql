# BastionSQL GitOps Starter

This project contains a contract for the demo's existing `commerce-orders` API and two reusable components. The manifest lists the files that participate in project operations. Start the demo in a separate terminal with `bastionsql demo`, then run these Bash commands from the repository root.

```bash
cd examples/gitops-starter
bastionsql context set commerce-demo --control-server http://127.0.0.1:4174 --environment prod
export BASTION_CONTEXT=commerce-demo
bastionsql project lint
export BASTION_TOKEN=bsql_a_demo_admin_01
bastionsql project plan
bastionsql project apply
bastionsql project plan --exit-code
export BASTION_TOKEN=bsql_a_demo_author_01
bastionsql api debug commerce-orders --env prod
bastionsql api propose commerce-orders --env prod
```

`project plan` compares the manifest with saved drafts and components. `project apply` reports each resource it saves. Re-running it after a partial failure skips resources that already match. Drafts and components are shared across an instance. Candidate submission and activation target a specific environment.

`api diff -f apis --env prod --exit-code` compares the same files with **published definitions**. Both diff commands with `--exit-code` return 0 for a match, 2 for changes and 1 for an error. A new candidate has its own ID and freezes the submitted definition and acceptance cases. Use this ID for `review acceptance`, `review impact`, `review approve` and `review activate`. A failing acceptance case produces a nonzero exit and blocks activation.

For a fresh API ID and a complete first call as a field-restricted consumer, follow the [CLI quickstart](../../README.md#install-the-cli-and-publish-your-first-api). `bastionsql init` also generates a GitHub Actions workflow that installs the pinned CLI release, verifies its checksum and runs `project lint`. Its release tag must have the Linux AMD64 archive and `checksums.txt` attached.
