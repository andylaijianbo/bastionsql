"""BastionSQL consumer SDK for Python 3.8+ (standard library only).

Handles bearer auth, BASTION_* error parsing, retries for 429/502/503/504 and
server-flagged retryable errors (Retry-After or jittered backoff), keyset
pagination and X-RateLimit-* headers. Non-idempotent methods are retried only
when the request carries an Idempotency-Key.
"""

from __future__ import annotations

import json
import random
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterator, List, Optional, Tuple


_RETRYABLE_STATUS = {429, 502, 503, 504}
_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def _backoff(attempt: int) -> float:
    """Exponential backoff with full jitter, in seconds."""
    return random.uniform(0, 0.25 * (2**attempt))


class BastionError(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: Optional[Dict[str, Any]] = None,
        action: Optional[str] = None,
        remediation_hint: Optional[str] = None,
        trace_id: Optional[str] = None,
        retry_after: Optional[float] = None,
        server_retryable: Optional[bool] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code or f"HTTP_{status}"
        self.message = message
        self.details = details or {}
        self.action = action
        self.remediation_hint = remediation_hint
        self.trace_id = trace_id
        self.retry_after = retry_after
        self.server_retryable = server_retryable

    @property
    def retryable(self) -> bool:
        """True for transient failures. A 202 approval-required result never is."""
        if self.status == 202:
            return False
        return self.status in _RETRYABLE_STATUS or bool(self.server_retryable)


def _number(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    try:
        n = float(value)
        return int(n) if n.is_integer() else n
    except ValueError:
        return None


def _problem_payload(body: Any) -> Dict[str, Any]:
    """Normalize a 2.0 error body to flat fields.

    HTTP errors are RFC 9457 problem details with top-level code/detail; OAuth
    endpoints return RFC 6749 {"error": "<code>", "error_description": ...}.
    The pre-2.0 {"error": {...}} envelope is no longer read.
    """
    if not isinstance(body, dict):
        return {}
    if isinstance(body.get("error"), str):
        return {"code": body["error"], "message": body.get("error_description") or body["error"]}
    if body.get("code"):
        return dict(body, message=body.get("detail") or body.get("title"))
    return {}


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

    def get_openapi(self, env: str = "prod") -> Dict[str, Any]:
        """Fetch the Data Plane OpenAPI 3.1 description of APIs this consumer may call."""
        _status, _headers, raw = self._send("GET", "/svc/_openapi", query={"env": env})
        return raw

    def _request(
        self,
        method: str,
        path: str,
        query: Dict[str, Any],
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        token: Optional[str] = None,
    ) -> Dict[str, Any]:
        status, res_headers, raw = self._send(method, path, query, body=body, headers=headers, token=token)
        if status == 202:
            # BASTION_WRITE_APPROVAL_REQUIRED: the write did not run, whatever the body shape.
            raise self._error_from_payload(202, _problem_payload(raw), res_headers, "Accepted")
        return {
            "data": raw.get("data", []),
            "meta": raw.get("meta", {}),
            "rateLimit": {
                "limit": _number(res_headers.get("X-RateLimit-Limit")),
                "remaining": _number(res_headers.get("X-RateLimit-Remaining")),
                "resetUnix": _number(res_headers.get("X-RateLimit-Reset")),
            },
            "raw": raw,
        }

    def _send(
        self,
        method: str,
        path: str,
        query: Dict[str, Any],
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        token: Optional[str] = None,
    ) -> Tuple[int, Any, Any]:
        """Run one logical request with auth, timeout and retries; return (status, headers, parsed JSON)."""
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

        # Retrying a write without an idempotency key could apply it twice.
        can_retry = method.upper() in _SAFE_METHODS or any(k.lower() == "idempotency-key" for k in request_headers)
        for attempt in range(self.max_retries + 1):
            req = urllib.request.Request(url, data=data, headers=request_headers, method=method.upper())
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    raw = json.loads(res.read().decode("utf-8") or "{}")
                    return res.status, res.headers, raw
            except urllib.error.HTTPError as err:
                error = self._to_error(err)
                if can_retry and error.retryable and attempt < self.max_retries:
                    time.sleep(error.retry_after if error.retry_after is not None else _backoff(attempt))
                    continue
                raise error from None
            except urllib.error.URLError:
                if can_retry and attempt < self.max_retries:
                    time.sleep(_backoff(attempt))
                    continue
                raise
        raise RuntimeError("unreachable")

    def _to_error(self, err: urllib.error.HTTPError) -> BastionError:
        try:
            body = json.loads(err.read().decode("utf-8") or "{}")
        except Exception:  # noqa: BLE001 - non-JSON error bodies fall back to HTTP status
            body = {}
        payload = _problem_payload(body)
        return self._error_from_payload(err.code, payload, err.headers, str(err.reason))

    @staticmethod
    def _error_from_payload(status: int, payload: Dict[str, Any], headers: Any, reason: str) -> BastionError:
        # The server sends flat fields: retryable, action, remediationHint.
        retry_after = _number(headers.get("Retry-After")) if headers else None
        return BastionError(
            status=status,
            code=payload.get("code") or f"HTTP_{status}",
            message=payload.get("message") or reason,
            details=payload.get("details"),
            action=payload.get("action"),
            remediation_hint=payload.get("remediationHint"),
            trace_id=payload.get("traceId"),
            retry_after=retry_after,
            server_retryable=payload.get("retryable"),
        )
