"""Standard-library unittest suite for the BastionSQL Python consumer SDK."""

from __future__ import annotations

import http.server
import json
import threading
import unittest
from typing import Any, Callable, Dict, List, Optional, Tuple
from unittest import mock
from urllib.parse import parse_qs, urlparse

from bastionsql import BastionClient, BastionError

RecordedRequest = Dict[str, Any]
HandlerFn = Callable[[http.server.BaseHTTPRequestHandler, bytes], Tuple[int, Any, Dict[str, str]]]


class _MockServer:
    def __init__(self) -> None:
        self.requests: List[RecordedRequest] = []
        self.handler: HandlerFn = self._default_handler
        parent = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                body = self.rfile.read(length) if length else b""
                parent.requests.append(
                    {
                        "method": self.command,
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": body.decode("utf-8"),
                    }
                )
                status, payload, extra_headers = parent.handler(self, body)
                if isinstance(payload, bytes):
                    raw = payload
                    content_type = extra_headers.get("Content-Type", "text/plain")
                else:
                    raw = json.dumps(payload).encode("utf-8")
                    content_type = extra_headers.get("Content-Type", "application/json")
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(raw)))
                for key, value in extra_headers.items():
                    if key.lower() != "content-type":
                        self.send_header(key, value)
                self.end_headers()
                self.wfile.write(raw)

            do_GET = _handle
            do_POST = _handle
            do_PUT = _handle
            do_PATCH = _handle
            do_DELETE = _handle

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        host, port = self._httpd.server_address
        self.base_url = f"http://{host}:{port}"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    @staticmethod
    def _default_handler(
        _req: http.server.BaseHTTPRequestHandler,
        _body: bytes,
    ) -> Tuple[int, Any, Dict[str, str]]:
        return 404, {"code": "BASTION_NOT_FOUND", "detail": "unhandled"}, {}

    def reset(self, handler: Optional[HandlerFn] = None) -> None:
        self.requests = []
        self.handler = handler or self._default_handler

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2)


class BastionClientTest(unittest.TestCase):
    server: _MockServer

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = _MockServer()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.close()

    def setUp(self) -> None:
        self.server.reset()

    def test_constructor_validation_and_base_url_normalization(self) -> None:
        with self.assertRaises(ValueError):
            BastionClient("", "bsql_c_test")
        with self.assertRaises(ValueError):
            BastionClient(self.server.base_url, "")
        client = BastionClient(self.server.base_url + "///", "bsql_c_test")
        self.assertEqual(client.base_url, self.server.base_url)

    def test_invoke_params_headers_and_rate_limit(self) -> None:
        def handler(_req: http.server.BaseHTTPRequestHandler, _body: bytes) -> Tuple[int, Any, Dict[str, str]]:
            return (
                200,
                {
                    "data": [{"id": 1, "order_no": "ORD-1"}],
                    "meta": {"api": "commerce/orders", "release": 3, "rowCount": 1, "traceId": "tr-1"},
                },
                {
                    "X-RateLimit-Limit": "120",
                    "X-RateLimit-Remaining": "116",
                    "X-RateLimit-Reset": "1760000000",
                },
            )

        self.server.reset(handler)
        client = BastionClient(self.server.base_url, "bsql_c_default")
        res = client.invoke(
            "commerce/orders",
            params={"env": "prod", "status": ["paid", "shipped"], "skipped": None, "amount_gte": 100},
            fields=["id", "order_no"],
            page_size=25,
            cursor="cur_0",
            max_response_bytes=4096,
            token="bsql_c_override",
            headers={"X-Delegated-User-Token": "obo_123"},
        )

        self.assertEqual(len(self.server.requests), 1)
        req = self.server.requests[0]
        self.assertEqual(req["method"], "GET")
        self.assertEqual(req["headers"]["authorization"], "Bearer bsql_c_override")
        self.assertEqual(req["headers"]["accept"], "application/json")
        self.assertEqual(req["headers"]["x-delegated-user-token"], "obo_123")

        parsed = urlparse(req["path"])
        qs = parse_qs(parsed.query)
        self.assertEqual(parsed.path, "/svc/commerce/orders")
        self.assertEqual(qs["env"], ["prod"])
        self.assertEqual(qs["status"], ["paid", "shipped"])
        self.assertNotIn("skipped", qs)
        self.assertEqual(qs["amount_gte"], ["100"])
        self.assertEqual(qs["fields"], ["id,order_no"])
        self.assertEqual(qs["pageSize"], ["25"])
        self.assertEqual(qs["cursor"], ["cur_0"])
        self.assertEqual(qs["maxResponseBytes"], ["4096"])

        self.assertEqual(res["data"], [{"id": 1, "order_no": "ORD-1"}])
        self.assertEqual(res["meta"]["release"], 3)
        self.assertEqual(
            res["rateLimit"],
            {"limit": 120, "remaining": 116, "resetUnix": 1760000000},
        )

    def test_invoke_path_prefix_normalization(self) -> None:
        self.server.reset(lambda _r, _b: (200, {"data": [], "meta": {}}, {}))
        client = BastionClient(self.server.base_url, "bsql_c_test")
        client.invoke("/commerce/orders")
        client.invoke("/svc/commerce/orders")
        self.assertEqual(self.server.requests[0]["path"], "/svc/commerce/orders")
        self.assertEqual(self.server.requests[1]["path"], "/svc/commerce/orders")

    def test_request_sends_json_body_and_headers(self) -> None:
        self.server.reset(lambda _r, _b: (200, {"data": [{"ok": True}], "meta": {"rowCount": 1}}, {}))
        client = BastionClient(self.server.base_url, "bsql_c_writer")
        res = client.request(
            "post",
            "/inventory/restock",
            params={"env": "prod", "ignored": None},
            body={"sku": "SKU-1", "delta": 5},
            headers={"Idempotency-Key": "idem-abc"},
        )

        self.assertEqual(len(self.server.requests), 1)
        req = self.server.requests[0]
        self.assertEqual(req["method"], "POST")
        self.assertEqual(req["path"], "/svc/inventory/restock?env=prod")
        self.assertEqual(req["headers"]["authorization"], "Bearer bsql_c_writer")
        self.assertEqual(req["headers"]["content-type"], "application/json")
        self.assertEqual(req["headers"]["idempotency-key"], "idem-abc")
        self.assertEqual(json.loads(req["body"]), {"sku": "SKU-1", "delta": 5})
        self.assertEqual(res["data"], [{"ok": True}])

    def test_paginate_keyset_cursor_loop(self) -> None:
        pages = {
            "start": {"data": [{"id": 1}], "meta": {"rowCount": 1, "nextCursor": "c2"}},
            "c2": {"data": [{"id": 2}], "meta": {"rowCount": 1, "nextCursor": "c3"}},
            "c3": {"data": [{"id": 3}], "meta": {"rowCount": 1}},
        }

        def handler(req: http.server.BaseHTTPRequestHandler, _body: bytes) -> Tuple[int, Any, Dict[str, str]]:
            cursor = parse_qs(urlparse(req.path).query).get("cursor", ["start"])[0]
            return 200, pages[cursor], {}

        self.server.reset(handler)
        client = BastionClient(self.server.base_url, "bsql_c_test")
        ids = [row["id"] for page in client.paginate("commerce/orders", params={"env": "prod"}, page_size=1) for row in page["data"]]
        self.assertEqual(ids, [1, 2, 3])
        cursors = [parse_qs(urlparse(r["path"]).query).get("cursor", [None])[0] for r in self.server.requests]
        self.assertEqual(cursors, [None, "c2", "c3"])

    def test_get_openapi_and_error(self) -> None:
        def handler(req: http.server.BaseHTTPRequestHandler, _body: bytes) -> Tuple[int, Any, Dict[str, str]]:
            if req.headers.get("Authorization") == "Bearer bsql_c_ok":
                return 200, {"openapi": "3.1.0", "info": {"title": "BastionSQL Catalog"}, "paths": {}}, {}
            return 403, {"code": "BASTION_FORBIDDEN", "detail": "insufficient scope", "traceId": "tr-oa"}, {}

        self.server.reset(handler)
        ok_client = BastionClient(self.server.base_url, "bsql_c_ok")
        doc = ok_client.get_openapi()
        self.assertEqual(doc["openapi"], "3.1.0")
        self.assertEqual(self.server.requests[0]["path"], "/svc/_openapi?env=prod")

        denied_client = BastionClient(self.server.base_url, "bsql_c_denied")
        with self.assertRaises(BastionError) as ctx:
            denied_client.get_openapi()
        self.assertEqual(ctx.exception.status, 403)
        self.assertEqual(ctx.exception.code, "BASTION_FORBIDDEN")
        self.assertEqual(ctx.exception.trace_id, "tr-oa")

    def test_bastion_error_parsing_and_no_retry_on_4xx(self) -> None:
        def handler(_req: http.server.BaseHTTPRequestHandler, _body: bytes) -> Tuple[int, Any, Dict[str, str]]:
            return (
                403,
                {
                    "code": "BASTION_FIELD_DENIED",
                    "detail": "field ssn is denied",
                    "details": {"field": "ssn"},
                    "retryable": False,
                    "action": "remove_field",
                    "remediationHint": "drop ssn from fields",
                    "traceId": "tr-err-1",
                },
                {},
            )

        self.server.reset(handler)
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=3)
        with self.assertRaises(BastionError) as ctx:
            client.invoke("hr/employees", fields=["ssn"])

        err = ctx.exception
        self.assertEqual(err.status, 403)
        self.assertEqual(err.code, "BASTION_FIELD_DENIED")
        self.assertEqual(err.message, "field ssn is denied")
        self.assertEqual(err.details, {"field": "ssn"})
        self.assertEqual(err.action, "remove_field")
        self.assertEqual(err.remediation_hint, "drop ssn from fields")
        self.assertFalse(hasattr(err, "remediation"))
        self.assertEqual(err.trace_id, "tr-err-1")
        self.assertIsNone(err.retry_after)
        self.assertFalse(err.retryable)
        self.assertEqual(len(self.server.requests), 1)

    def test_retry_on_429_and_5xx_with_retry_after(self) -> None:
        attempts = {"count": 0}

        def handler(_req: http.server.BaseHTTPRequestHandler, _body: bytes) -> Tuple[int, Any, Dict[str, str]]:
            attempts["count"] += 1
            if attempts["count"] == 1:
                return 429, {"code": "BASTION_RATE_LIMITED", "detail": "slow down"}, {"Retry-After": "1.5"}
            if attempts["count"] == 2:
                return 503, {"code": "BASTION_UPSTREAM_ERROR", "detail": "unavailable"}, {}
            return 200, {"data": [{"ok": True}], "meta": {"rowCount": 1}}, {}

        self.server.reset(handler)
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=3)
        with mock.patch("bastionsql.time.sleep") as mock_sleep:
            res = client.invoke("commerce/orders")

        self.assertEqual(attempts["count"], 3)
        self.assertEqual(res["data"], [{"ok": True}])
        self.assertEqual(mock_sleep.call_args_list[0], mock.call(1.5))
        jittered = mock_sleep.call_args_list[1].args[0]
        self.assertTrue(0 <= jittered <= 0.5, jittered)

    def test_retry_exhaustion_raises_bastion_error(self) -> None:
        self.server.reset(
            lambda _r, _b: (
                429,
                {"code": "BASTION_RATE_LIMITED", "detail": "quota hit"},
                {"Retry-After": "0"},
            )
        )
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=2)
        with mock.patch("bastionsql.time.sleep") as mock_sleep:
            with self.assertRaises(BastionError) as ctx:
                client.invoke("commerce/orders")

        self.assertEqual(len(self.server.requests), 3)
        self.assertEqual(mock_sleep.call_args_list, [mock.call(0), mock.call(0)])
        self.assertEqual(ctx.exception.status, 429)
        self.assertEqual(ctx.exception.code, "BASTION_RATE_LIMITED")
        self.assertEqual(ctx.exception.retry_after, 0)
        self.assertTrue(ctx.exception.retryable)

    def test_202_write_approval_required_raises(self) -> None:
        self.server.reset(
            lambda _r, _b: (
                202,
                {"code": "BASTION_WRITE_APPROVAL_REQUIRED", "detail": "needs ticket", "retryable": False, "action": "request_approval"},
                {},
            )
        )
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=3)
        with self.assertRaises(BastionError) as ctx:
            client.request("POST", "inventory/restock", body={"sku": "a"}, headers={"Idempotency-Key": "k1"})
        self.assertEqual(ctx.exception.status, 202)
        self.assertEqual(ctx.exception.code, "BASTION_WRITE_APPROVAL_REQUIRED")
        self.assertEqual(ctx.exception.action, "request_approval")
        self.assertFalse(ctx.exception.retryable)
        self.assertEqual(len(self.server.requests), 1)

    def test_write_retried_only_with_idempotency_key(self) -> None:
        self.server.reset(
            lambda _r, _b: (503, {"code": "BASTION_DATASOURCE_UNAVAILABLE", "detail": "down"}, {"Retry-After": "0"})
        )
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=2)
        with mock.patch("bastionsql.time.sleep"):
            with self.assertRaises(BastionError):
                client.request("POST", "inventory/restock", body={"sku": "a"})
            self.assertEqual(len(self.server.requests), 1, "unkeyed POST must not be retried")
            self.server.requests.clear()
            with self.assertRaises(BastionError):
                client.request("POST", "inventory/restock", body={"sku": "a"}, headers={"Idempotency-Key": "k2"})
            self.assertEqual(len(self.server.requests), 3, "keyed POST is safe to retry")

    def test_rfc9457_problem_without_legacy_envelope(self) -> None:
        self.server.reset(
            lambda _r, _b: (
                404,
                {"type": "https://example/docs/errors.md#bastion_not_found", "title": "Not Found", "status": 404,
                 "detail": "API not found", "code": "BASTION_NOT_FOUND", "retryable": False, "traceId": "tr-p"},
                {},
            )
        )
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=0)
        with self.assertRaises(BastionError) as ctx:
            client.invoke("missing")
        self.assertEqual(ctx.exception.code, "BASTION_NOT_FOUND")
        self.assertEqual(ctx.exception.message, "API not found")
        self.assertEqual(ctx.exception.trace_id, "tr-p")

    def test_202_rfc9457_problem_without_legacy_envelope_raises(self) -> None:
        self.server.reset(
            lambda _r, _b: (
                202,
                {"type": "https://example/docs/errors.md#bastion_write_approval_required", "title": "Accepted",
                 "status": 202, "code": "BASTION_WRITE_APPROVAL_REQUIRED", "detail": "approval ticket required",
                 "remediationHint": "attach an approval ticket"},
                {},
            )
        )
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=3)
        with self.assertRaises(BastionError) as ctx:
            client.request("POST", "inventory/restock", body={"sku": "a"}, headers={"Idempotency-Key": "k1"})
        self.assertEqual(ctx.exception.status, 202)
        self.assertEqual(ctx.exception.code, "BASTION_WRITE_APPROVAL_REQUIRED")
        self.assertEqual(ctx.exception.message, "approval ticket required")
        self.assertEqual(ctx.exception.remediation_hint, "attach an approval ticket")
        self.assertFalse(ctx.exception.retryable)
        self.assertEqual(len(self.server.requests), 1)

    def test_202_without_error_body_still_raises(self) -> None:
        self.server.reset(lambda _r, _b: (202, {}, {}))
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=0)
        with self.assertRaises(BastionError) as ctx:
            client.invoke("inventory/restock")
        self.assertEqual(ctx.exception.status, 202)

    def test_get_openapi_retries_transient_failure(self) -> None:
        attempts = {"count": 0}

        def handler(_req: http.server.BaseHTTPRequestHandler, _body: bytes) -> Tuple[int, Any, Dict[str, str]]:
            attempts["count"] += 1
            if attempts["count"] == 1:
                return 503, {"code": "BASTION_UPSTREAM_ERROR", "detail": "unavailable"}, {"Retry-After": "0"}
            return 200, {"openapi": "3.1.0", "paths": {}}, {}

        self.server.reset(handler)
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=2)
        with mock.patch("bastionsql.time.sleep") as mock_sleep:
            doc = client.get_openapi("staging")
        self.assertEqual(doc, {"openapi": "3.1.0", "paths": {}})
        self.assertEqual(attempts["count"], 2)
        self.assertEqual(mock_sleep.call_args_list, [mock.call(0)])
        self.assertEqual(self.server.requests[1]["path"], "/svc/_openapi?env=staging")

    def test_non_json_error_fallback(self) -> None:
        self.server.reset(lambda _r, _b: (400, b"plain text error", {"Content-Type": "text/plain"}))
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=0)
        with self.assertRaises(BastionError) as ctx:
            client.invoke("commerce/orders")
        self.assertEqual(ctx.exception.status, 400)
        self.assertEqual(ctx.exception.code, "HTTP_400")


if __name__ == "__main__":
    unittest.main()

    def test_legacy_error_envelope_not_parsed_and_oauth_string_parsed(self) -> None:
        self.server.reset(lambda _r, _b: (403, {"error": {"code": "BASTION_FORBIDDEN", "message": "legacy"}}, {}))
        client = BastionClient(self.server.base_url, "bsql_c_test", max_retries=0)
        with self.assertRaises(BastionError) as ctx:
            client.invoke("orders")
        self.assertEqual(ctx.exception.code, "HTTP_403")
        self.assertFalse(hasattr(ctx.exception, "remediation"))

        self.server.reset(lambda _r, _b: (400, {"error": "invalid_grant", "error_description": "code expired"}, {}))
        with self.assertRaises(BastionError) as ctx2:
            client.request("POST", "token", body={"grant_type": "authorization_code"})
        self.assertEqual(ctx2.exception.code, "invalid_grant")
        self.assertEqual(ctx2.exception.message, "code expired")
