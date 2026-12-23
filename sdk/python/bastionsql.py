"""BastionSQL consumer SDK for Python 3.8+ (standard library only).

Handles bearer auth, BASTION_* error parsing, retries for 429/5xx with
Retry-After, keyset pagination and X-RateLimit-* headers.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterator, List, Optional


class BastionError(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: Optional[Dict[str, Any]] = None,
        remediation: Optional[Dict[str, Any]] = None,
        trace_id: Optional[str] = None,
        retry_after: Optional[float] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code or f"HTTP_{status}"
        self.message = message
        self.details = details or {}
        self.remediation = remediation or {}
        self.trace_id = trace_id
        self.retry_after = retry_after

    @property
    def retryable(self) -> bool:
        return self.status == 429 or self.status >= 500 or bool(self.remediation.get("retryable"))


def _number(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    try:
        n = float(value)
        return int(n) if n.is_integer() else n
    except ValueError:
        return None


class BastionClient:
    def __init__(self, base_url: str, token: str, max_retries: int = 3, timeout: float = 30.0) -> None:
        if not base_url:
            raise ValueError("base_url is required")
        if not token:
            raise ValueError("token is required")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.max_retries = max_retries
        self.timeout = timeout

    def invoke(self, path: str, params: Optional[Dict[str, Any]] = None, **options: Any) -> Dict[str, Any]:
        query = dict(params or {})
        fields = options.get("fields")
        if fields:
            query["fields"] = ",".join(fields)
        if options.get("page_size"):
            query["pageSize"] = str(options["page_size"])
        if options.get("cursor"):
            query["cursor"] = options["cursor"]
        if options.get("max_response_bytes"):
            query["maxResponseBytes"] = str(options["max_response_bytes"])
        headers = dict(options.get("headers") or {})
        return self._request("GET", path, query=query, headers=headers, token=options.get("token"))

    def request(
        self,
        method: str,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        token: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self._request(method, path, query=dict(params or {}), body=body, headers=headers or {}, token=token)

    def paginate(self, path: str, params: Optional[Dict[str, Any]] = None, **options: Any) -> Iterator[Dict[str, Any]]:
        cursor = options.pop("cursor", None)
        while True:
            page = self.invoke(path, params=params, cursor=cursor, **options)
            yield page
            cursor = (page.get("meta") or {}).get("nextCursor")
            if not cursor:
                return

    def get_openapi(self) -> Dict[str, Any]:
        url = f"{self.base_url}/api/v1/catalog/openapi?env=prod"
        req = urllib.request.Request(url, headers={"Accept": "application/json", "Authorization": f"Bearer {self.token}"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            raise self._to_error(err) from None

    def _request(
        self,
        method: str,
        path: str,
        query: Dict[str, Any],
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        token: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not path.startswith("/svc/"):
            path = "/svc" + (path if path.startswith("/") else "/" + path)
        flat: List[tuple] = []
        for key, value in query.items():
            if value is None:
                continue
            if isinstance(value, (list, tuple)):
                flat.extend((key, str(item)) for item in value)
            else:
                flat.append((key, str(value)))
        encoded = urllib.parse.urlencode(flat)
        url = f"{self.base_url}{path}" + (f"?{encoded}" if encoded else "")
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request_headers = {"Accept": "application/json", "Authorization": f"Bearer {token or self.token}"}
        request_headers.update(headers or {})
        if data is not None:
            request_headers["Content-Type"] = "application/json"

        for attempt in range(self.max_retries + 1):
            req = urllib.request.Request(url, data=data, headers=request_headers, method=method.upper())
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    raw = json.loads(res.read().decode("utf-8") or "{}")
                    return {
                        "data": raw.get("data", []),
                        "meta": raw.get("meta", {}),
                        "rateLimit": {
                            "limit": _number(res.headers.get("X-RateLimit-Limit")),
                            "remaining": _number(res.headers.get("X-RateLimit-Remaining")),
                            "resetUnix": _number(res.headers.get("X-RateLimit-Reset")),
                        },
                        "raw": raw,
                    }
            except urllib.error.HTTPError as err:
                error = self._to_error(err)
                if error.retryable and attempt < self.max_retries:
                    time.sleep(error.retry_after if error.retry_after is not None else 0.25 * (2**attempt))
                    continue
                raise error from None
            except urllib.error.URLError:
                if attempt < self.max_retries:
                    time.sleep(0.25 * (2**attempt))
                    continue
                raise
        raise RuntimeError("unreachable")

    def _to_error(self, err: urllib.error.HTTPError) -> BastionError:
        retry_after = _number(err.headers.get("Retry-After")) if err.headers else None
        payload: Dict[str, Any] = {}
        try:
            payload = json.loads(err.read().decode("utf-8") or "{}").get("error") or {}
        except Exception:  # noqa: BLE001 - non-JSON error bodies fall back to HTTP status
            payload = {}
        return BastionError(
            status=err.code,
            code=payload.get("code") or f"HTTP_{err.code}",
            message=payload.get("message") or str(err.reason),
            details=payload.get("details"),
            remediation=payload.get("remediation"),
            trace_id=payload.get("traceId"),
            retry_after=retry_after,
        )
