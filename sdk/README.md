# BastionSQL Consumer SDKs

Thin, dependency-free clients for the governed data plane (`/svc/*` and
`/mcp`). Both handle bearer auth, `BASTION_*` error payloads, retries for
429/5xx using `Retry-After`, keyset pagination (`meta.nextCursor`) and
`X-RateLimit-*` response headers.

## TypeScript

Copy [`typescript/bastionsql.ts`](./typescript/bastionsql.ts) into your project
(or bundle it with your existing build).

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

Copy [`python/bastionsql.py`](./python/bastionsql.py) into your project
(standard library only, Python 3.8+).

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
