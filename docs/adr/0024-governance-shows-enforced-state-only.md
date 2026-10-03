# Governance screens show enforced state only

A governance screen may show a control as active only when the platform produced that state by enforcing it. Package scan results, policy matrices, and similar catalogs that are currently static data must be labelled "not enforced in this version" or hidden until an enforcing component writes them.

## Scope

Applies to the package registry, CRUD policy, Python runtime limits, and any future governance catalog. ADR-0009 and ADR-0013 remain the target defaults; this ADR only governs how unimplemented controls are presented.

## Consequences

Demos and pilots cannot mistake a mock for a control. `governance.js` catalogs are either fed by real enforcement or marked as reference material.
