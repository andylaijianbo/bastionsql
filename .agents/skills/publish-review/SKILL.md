---
name: publish-review
description: Use when submitting review. Agents execute up to propose and hand off to human review. Agents must NEVER approve, activate, or rollback.
---

# Publish Review

Use when submitting changes for publication review.

> [!IMPORTANT]
> **Agent Boundaries & Governance Constraints (R2)**
> - AI agents and authoring automation MUST stop after `dataapi api propose <id>`.
> - Agents are **strictly forbidden** from calling `approve`, `activate`, or `rollback`.
> - Review, approval, and release activation require independent human reviewers and governance administrators (ADR-0019).

## Protocol

1. Author-side actions in Workspaces prepare changes and submit review using `dataapi api propose <id>`.
2. Proposing creates an immutable Candidate on Studio Server bound to the definition hash (ADR-0018).
3. Once proposed, release the workspace edit lock with `dataapi lock release <id>`.
4. The agent **stops execution** and reports the proposed candidate ID and status to the human operator.
5. Authorized independent reviewers perform review, testing, and approval in the Studio UI or via secure platform tooling.

```
# Agent-permitted command:
dataapi api propose <id>
dataapi lock release <id>

# Commands RESERVED EXCLUSIVELY for human reviewers / platform admins:
# (AGENTS MUST NEVER EXECUTE THESE)
# dataapi api approve <cid>
# dataapi api request-changes <cid>
# dataapi api activate <cid>
# dataapi api rollback <id> [--to N]
```

## Edit Lock

One exclusive leased lock per SQL API.

- Author-side (`submit`, `propose`) fail without the caller's lock: `SQLAPI_LOCK_REQUIRED`.
- After a successful `propose`, release the lock so other team members can access or view candidate status.
- Reviewer actions do not take the author's lock and must never edit Workspace definition files.

Actor defaults come from `studio.yaml`. Override with `--actor` or `DATAAPI_ACTOR`.

## Error codes

| Code | When |
|---|---|
| `SQLAPI_LOCK_HELD` | Another actor holds an unexpired Edit Lock |
| `SQLAPI_LOCK_REQUIRED` | Mutating call without a lock held by the caller |
| `SQLAPI_LOCK_STALE` | Caller does not hold a valid lock and on-disk hash ≠ `head.json` |
| `SQLAPI_VALIDATION_FAILED` | Definition fails current validate rules |
| `SQLAPI_FIELD_DENIED` | `debug` was called with a Denied name in `--field` |
| `SQLAPI_PUBLISH_NEEDS_APPROVAL` | High-risk publish without approval |
| `SQLAPI_SELF_APPROVAL` | Proposer attempting to approve their own candidate |
