# BastionSQL Consumer SDKs

Thin, dependency-free clients for the governed data plane (`/svc/*` and
`/mcp`). Both handle bearer auth, `BASTION_*` error payloads, retries for
429/5xx using `Retry-After`, keyset pagination (`meta.nextCursor`) and
`X-RateLimit-*` response headers.

## TypeScript

Package metadata lives in [`typescript/package.json`](./typescript/package.json)
and [`typescript/tsconfig.json`](./typescript/tsconfig.json) (`@bastionsql/sdk`,
zero runtime dependencies). You can also copy
[`typescript/bastionsql.ts`](./typescript/bastionsql.ts) directly into your
project.

```bash
# Run the native Node 22 test suite (no install required)
node --test sdk/typescript/bastionsql.test.ts

# Typecheck / build declaration & ESM output (after installing devDependencies)
npm --prefix sdk/typescript install
npm --prefix sdk/typescript run typecheck
npm --prefix sdk/typescript run build
```

```ts
import { BastionClient, BastionError } from "./bastionsql";

const client = new BastionClient({
  baseUrl: "https://bastion.example.com",
  token: process.env.BASTION_CONSUMER_TOKEN!,
});

try {
  const page = await client.invoke("commerce/orders", {
    params: { env: "prod", status: "paid", amount_gte: 100 },
    fields: ["id", "order_no", "status", "total_cents"],
    pageSize: 50,
  });
  console.log(page.data, page.meta.nextCursor, page.rateLimit);

  for await (const next of client.paginate("commerce/orders", { params: { env: "prod" } })) {
    console.log(next.meta.rowCount);
  }
} catch (err) {
  if (err instanceof BastionError) {
    console.error(err.status, err.code, err.message, err.details, err.retryAfterSec);
  }
}
```

For write APIs use `client.request("POST", "inventory/restock", { params: { env: "prod" }, body: { ... } })`
and supply `headers: { "Idempotency-Key": crypto.randomUUID() }`.

## Python

Package metadata lives in [`python/pyproject.toml`](./python/pyproject.toml)
(`bastionsql-sdk`, standard library only, Python 3.8+). You can install it
directly or copy [`python/bastionsql.py`](./python/bastionsql.py) into your
project.

```bash
# Run the standard-library unittest suite
python3 -m unittest discover -s sdk/python -p "test_*.py" -v

# Install locally (editable or regular)
python3 -m pip install ./sdk/python
```

```python
import os
from bastionsql import BastionClient, BastionError

client = BastionClient("https://bastion.example.com", os.environ["BASTION_CONSUMER_TOKEN"])
try:
    page = client.invoke(
        "/commerce/orders",
        params={"env": "prod", "status": "paid", "amount_gte": 100},
        fields=["id", "order_no", "status", "total_cents"],
        page_size=50,
    )
    print(len(page["data"]), page["meta"].get("nextCursor"), page["rateLimit"])

    for next_page in client.paginate("/commerce/orders", params={"env": "prod"}):
        print(next_page["meta"].get("rowCount"))
except BastionError as err:
    print(err.status, err.code, err.message, err.details, err.retry_after)
```

Both SDKs also expose `getOpenAPI()` for the authorized catalog document.
The Workbench catalog **Examples** tab produces runnable cURL, TypeScript,
Python and MCP snippets for the selected API and sample parameters.
