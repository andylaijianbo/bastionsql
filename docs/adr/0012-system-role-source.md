# System role source

System roles should come from enterprise IAM or SSO together with the internal application registry. IAM or SSO provides identity trust, while the application registry provides system ownership and lifecycle context.

The API Gateway should enforce tokens, rate limits, and traffic policy, but it should not be the source of system role ownership. Keeping ownership outside the gateway avoids coupling API access governance to gateway configuration.

DataAPI Studio should store role-to-API access bindings, allowed fields, environment scope, rate limit, expiration, approval record, and audit history. It should not become the authoritative identity source when an enterprise source exists.

If no enterprise source exists in the first rollout, platform-local system roles can be used as an MVP fallback, but they should be designed for migration to IAM or the internal application registry later.
