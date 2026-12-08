# BastionSQL GitOps Starter

Manage governed SQL APIs and reusable components declaratively in Git and reconcile them cleanly against any BastionSQL Control Plane.

## 5-Minute Workflow

```bash
# 1. Start local BastionSQL demo server in another terminal
bastionsql demo --host 127.0.0.1 --port 4174

# 2. Authenticate CLI using the seeded author token (or run interactive Device Flow via `bastionsql login`)
bastionsql login --server http://127.0.0.1:4174 --token bsql_a_demo_author_01
bastionsql whoami

# 3. Offline AST + contract validation (runs in CI with zero database needed)
bastionsql api lint examples/gitops-starter/apis/commerce-orders.yaml --dialect sqlite

# 4. Detect drift between local contracts and the live server (--exit-code returns non-zero on drift)
bastionsql api diff -f examples/gitops-starter/apis --env prod

# 5. Apply reusable components and contract drafts, then propose + review
bastionsql component apply -f examples/gitops-starter/components/mask-pii.yaml
bastionsql component apply -f examples/gitops-starter/components/guardrail-read.yaml
bastionsql api apply -f examples/gitops-starter/apis/commerce-orders.yaml
bastionsql api propose commerce-orders --env prod
```
