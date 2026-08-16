# Architecture Improvement Issues

## Issue 1: Deepen the Governance model

Status: Fixed

## What to build

Move Approval Policy, Risk Rule, Field Permission, Batch Write Audit, Error Code, and Data Source access facts behind a small model interface so governance screens and tests use one source of truth.

## Acceptance criteria

- [x] Governance screens render from shared model data.
- [x] Tests verify governance behavior through stable model-backed text, not duplicated literals.
- [x] PRD/ADR governance facts are no longer scattered across unrelated render functions.

## Blocked by

None - can start immediately.

## Issue 2: Add an Action Registry

Status: Fixed

## What to build

Move action-to-message behavior behind a small registry interface so `data-action` handling stops carrying all toast strings inline.

## Acceptance criteria

- [x] Action messages live in one registry.
- [x] Unknown actions still produce a safe default message.
- [x] Existing action buttons keep working.

## Blocked by

None - can start immediately.

## Issue 3: Deepen the API Catalog store

Status: Fixed

## What to build

Move API Catalog search, status filtering, grouping, and selection behind a catalog store interface.

## Acceptance criteria

- [x] API Catalog list uses store methods for search/filter/grouping.
- [x] Row selection uses store lookup instead of direct array scans in render code.
- [x] Tests continue to cover navigation from API Catalog into Debug Run.

## Blocked by

None - can start immediately.

## Issue 4: Extract Navigation state

Status: Backlog

## What to build

Move active view, selected SQL API context, and primary navigation grouping behind a navigation state interface.

## Acceptance criteria

- [ ] View transitions go through a single interface.
- [ ] Navigation grouping is declarative.
- [ ] Existing core flows remain covered by Playwright.

## Blocked by

Issue 3: Deepen the API Catalog store.

## Issue 5: Define Layout Shell tokens

Status: Backlog

## What to build

Create a stable layout shell and spacing token layer so page-specific grids stop relying on ad hoc width assumptions.

## Acceptance criteria

- [ ] Shell, resource panel, workspace, panel spacing, and dense table spacing use named layout tokens.
- [ ] The 1440px layout check remains stable.
- [ ] Future responsive work can change layout tokens without editing every page.

## Blocked by

None - can start immediately.
