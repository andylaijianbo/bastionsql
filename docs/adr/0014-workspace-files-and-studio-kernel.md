# Workspace files and Studio Kernel

We keep the human workbench (ADR-0001) but stop treating in-memory `Store` as the product. A Workspace of API Bundles is the source of truth; one Node Studio Kernel applies governance; `dataapi` CLI and `dataapi serve` are adapters on that Kernel. External coding agents edit Definition Files and run CLI commands, taught by skills. This beats a second browser-side rule engine (rules would fork) and beats a platform-object-only CLI (agents already edit files well).

## Scope update (2026-10-03)

Workspaces are drafting spaces. Publication, approval, execution, and consumer access are owned by one central Studio Server running the same Kernel code ([ADR-0018](0018-central-instance-owns-publication.md)).
