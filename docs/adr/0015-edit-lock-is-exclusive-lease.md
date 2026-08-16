# Edit Lock is an exclusive lease

Each SQL API in a Workspace has one Edit Lock, owned by the Studio Kernel and shared by CLI and Web. Authoring writes, submit, publish, and rollback require the caller to hold it; reads, Debug Run, and reviewer approve/request-changes do not. The lock is a time-limited lease with heartbeat, plus audited break, so a crashed agent cannot hold the API forever. We chose this over optimistic-only saves because two people must not mutate the same definition at the same time in one Workspace. The lock is not visible across separate git clones.
