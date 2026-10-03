# Central instance owns publication

One centrally managed Studio Server is the only authority for releases, approvals, access bindings, consumer credentials, and invocation records. Workspaces on developer machines or in git clones are drafting spaces: anyone with file access can change them, so nothing in a Workspace `.state/` directory is trusted for publication or data access.

A draft becomes a release candidate only when its Definition Files are proposed to the Studio Server, which recomputes the definition hash and re-runs validation and risk analysis with the same Studio Kernel code. Approval, activation, rollback, and execution happen only on the server, under authenticated identities.

## Scope

This refines ADR-0014: Definition Files and the shared Kernel stay; the Kernel now runs in two modes, local drafting and server publication. ADR-0015 stays valid for drafting inside one Workspace; Edit Lock is a collaboration aid, not a security boundary, and it does not gate publication. Cross-clone conflicts are resolved by the server's base-release check (a candidate built on a superseded release must be re-proposed). "Central" means one logical authority; it does not imply microservices or multiple nodes.

## Consequences

Local `approve`, `publish`, `schedule`, and `rollback` cannot produce a trusted outcome. In the first delivery they move behind the server; local-only use remains for demos and is labelled unverified. Debug Runs that touch real data also run on the server, because data source credentials stay platform-managed (ADR-0006).
