"""FastAPI surface tests for /health, /api/health, and authenticated /drive/* routes."""
from __future__ import annotations

import base64
import json
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from gws_ingest import api
from gws_ingest.config import Settings
from gws_ingest.worker_client import GOOGLE_DOC, MAX_DRIVE_BYTES, WorkerClient

FOLDER_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"
DOC_ID = "2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789"
BIN_ID = "3CdEfGhIjKlMnOpQrStUvWxYz_0123456789"
API_KEY = "test-secret-api-key"


def _settings(accounts: tuple[str, ...] = ("work@company.test", "personal@gmail.com")) -> Settings:
    return Settings(
        pg_dsn="postgresql://unused",
        worker_url="https://worker.test",
        worker_api_key="worker-key",
        guardian_url="https://guardian.test",
        guardian_token="g-tok",
        guardian_project="google-workspace-mcp",
        embed_model="@cf/baai/bge-m3",
        embed_dims=4,
        accounts=accounts,
        poll_seconds=300,
        api_key=API_KEY,
    )


class _StubCursor:
    def __init__(self, row: dict[str, Any]):
        self._row = row

    def fetchone(self) -> dict[str, Any]:
        return self._row


class _StubConn:
    def execute(self, sql: str, params: Any = None) -> _StubCursor:
        return _StubCursor(
            {
                "messages": 10,
                "chunks": 42,
                "drive_files": 7,
                "file_contents": 5,
                "ingest_jobs": 12,
                "backlog": 2,
                "errored": 1,
            }
        )

    def close(self) -> None:
        pass


def _make_worker_client(s: Settings, handler) -> WorkerClient:
    transport = httpx.MockTransport(handler)
    return WorkerClient(s, client=httpx.Client(transport=transport))


def _mcp_ok(result: dict[str, Any]) -> httpx.Response:
    return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": result}})


def _mcp_err(msg: str) -> httpx.Response:
    return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"isError": True, "content": [{"text": json.dumps({"ok": False, "error": msg})}]}})


def _parse_mcp_call(req: httpx.Request) -> tuple[str, dict[str, Any]]:
    body = json.loads(req.content)
    code: str = body["params"]["arguments"]["code"]
    # code is `return await tools.<name>(<json>);`
    prefix = "return await tools."
    rest = code[len(prefix):]
    name, arg_part = rest.split("(", 1)
    args = json.loads(arg_part.rsplit(")", 1)[0])
    return name, args


def _patch_health_deps(monkeypatch: pytest.MonkeyPatch, *, worker_ok: bool = True) -> None:
    monkeypatch.setattr(api.store, "connect", lambda dsn: _StubConn())
    monkeypatch.setattr(api, "embed", lambda s, texts: [[0.1, 0.2, 0.3, 0.4] for _ in texts])
    monkeypatch.setattr(
        api.httpx,
        "get",
        lambda url, timeout=20: httpx.Response(200 if worker_ok else 503, json={"ok": worker_ok}),
    )


def _auth_headers(token: str = API_KEY) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# ---- 1. Constant-time bearer auth (401) & malformed Drive refs (422) -----------------------


@pytest.mark.parametrize(
    ("method", "path", "payload"),
    [
        ("POST", "/drive/folders/list", {"folder": FOLDER_ID}),
        ("GET", f"/drive/folders/{FOLDER_ID}/files", None),
        ("POST", "/drive/files/pull", {"file": DOC_ID}),
        ("GET", f"/drive/files/{DOC_ID}/content", None),
        ("GET", f"/drive/docs/{DOC_ID}/ast", None),
    ],
)
def test_drive_routes_reject_missing_and_wrong_bearer_token(method: str, path: str, payload: dict | None):
    s = _settings()
    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, lambda req: _mcp_ok({})))
    client = TestClient(app)

    r_missing = client.request(method, path, json=payload)
    assert r_missing.status_code == 401

    r_wrong = client.request(method, path, json=payload, headers=_auth_headers("wrong-token"))
    assert r_wrong.status_code == 401


@pytest.mark.parametrize(
    ("method", "path", "payload"),
    [
        ("POST", "/drive/folders/list", {"folder": "not-a-valid-id"}),
        ("GET", "/drive/folders/not-a-valid-id/files", None),
        ("POST", "/drive/files/pull", {"file": "https://evil.example/file/d/12345"}),
        ("GET", "/drive/files/too-short/content", None),
        ("GET", "/drive/docs/bad-doc-id/ast", None),
    ],
)
def test_drive_routes_return_422_on_malformed_drive_refs(method: str, path: str, payload: dict | None):
    s = _settings()
    called = False

    def handler(req: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return _mcp_ok({})

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r = client.request(method, path, json=payload, headers=_auth_headers())
    assert r.status_code == 422
    assert not called


def test_folders_list_enforces_max_depth_le_5():
    s = _settings()
    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, lambda req: _mcp_ok({})))
    client = TestClient(app)

    r = client.post("/drive/folders/list", json={"folder": FOLDER_ID, "max_depth": 6}, headers=_auth_headers())
    assert r.status_code == 422


def test_folders_list_enforces_max_nodes_le_5000():
    s = _settings()
    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, lambda req: _mcp_ok({})))
    client = TestClient(app)

    r_post = client.post("/drive/folders/list", json={"folder": FOLDER_ID, "max_nodes": 5001}, headers=_auth_headers())
    assert r_post.status_code == 422

    r_get = client.get(f"/drive/folders/{FOLDER_ID}/files?max_nodes=5001", headers=_auth_headers())
    assert r_get.status_code == 422


# ---- 2. Personal-account fallback when Workspace returns empty / 404 ----------------------


def test_personal_account_fallback_when_workspace_returns_empty_or_404():
    s = _settings(("work@company.test", "personal@gmail.com"))
    calls: list[tuple[str, str | None]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        name, args = _parse_mcp_call(req)
        acc = args.get("as_user")
        calls.append((name, acc))
        if name == "get_file_metadata":
            if acc == "work@company.test":
                return _mcp_ok({"id": FOLDER_ID, "mimeType": "application/vnd.google-apps.folder"})
            return _mcp_ok({"id": FOLDER_ID, "mimeType": "application/vnd.google-apps.folder"})
        if name == "drive_folder_tree":
            if acc == "work@company.test":
                return _mcp_ok({"entries": [], "truncated": False})
            return _mcp_ok({
                "entries": [
                    {"id": DOC_ID, "name": "Resume.gdoc", "mimeType": GOOGLE_DOC, "path": "Resume.gdoc", "isFolder": False},
                ],
                "truncated": False,
            })
        return _mcp_err(f"unexpected {name}")

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r = client.post("/drive/folders/list", json={"folder": FOLDER_ID}, headers=_auth_headers())
    assert r.status_code == 200
    body = r.json()
    assert body["account"] == "personal@gmail.com"
    assert len(body["files"]) == 1
    assert body["files"][0]["id"] == DOC_ID

    r2 = client.get(f"/drive/folders/{FOLDER_ID}/files", headers=_auth_headers())
    assert r2.status_code == 200
    assert r2.json()["account"] == "personal@gmail.com"


# ---- 3. source_mime_type preservation after Markdown export -------------------------------


def test_pull_file_preserves_source_mime_type_after_markdown_export():
    s = _settings(("personal@gmail.com",))

    def handler(req: httpx.Request) -> httpx.Response:
        name, args = _parse_mcp_call(req)
        if name == "get_file_metadata":
            return _mcp_ok({"id": DOC_ID, "name": "Master Resume", "mimeType": GOOGLE_DOC, "modifiedTime": "2026-12-01T00:00:00Z"})
        if name == "drive_download_base64":
            assert args["exportMimeType"] == "text/markdown"
            md = "# Master Resume\nExperience..."
            return _mcp_ok({
                "name": "Master Resume.md",
                "mimeType": "text/markdown",
                "exported": True,
                "contentBase64": base64.b64encode(md.encode("utf-8")).decode("ascii"),
            })
        return _mcp_err(f"unexpected {name}")

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r = client.post("/drive/files/pull", json={"file": DOC_ID}, headers=_auth_headers())
    assert r.status_code == 200
    data = r.json()
    assert data["source_mime_type"] == GOOGLE_DOC
    assert data["delivered_mime_type"] == "text/markdown"
    assert data["exported"] is True
    assert data["name"] == "Master Resume"
    assert data["text"] == "# Master Resume\nExperience..."

    r_get = client.get(f"/drive/files/{DOC_ID}/content", headers=_auth_headers())
    assert r_get.status_code == 200
    assert r_get.json()["source_mime_type"] == GOOGLE_DOC


# ---- 4. 15 MB ceiling returns 413 ---------------------------------------------------------


def test_pull_file_over_15mb_returns_413():
    s = _settings(("personal@gmail.com",))
    oversize_b64 = base64.b64encode(b"x" * (MAX_DRIVE_BYTES + 1)).decode("ascii")

    def handler(req: httpx.Request) -> httpx.Response:
        name, _ = _parse_mcp_call(req)
        if name == "get_file_metadata":
            return _mcp_ok({"id": BIN_ID, "name": "huge.pdf", "mimeType": "application/pdf"})
        if name == "drive_download_base64":
            return _mcp_ok({
                "name": "huge.pdf",
                "mimeType": "application/pdf",
                "exported": False,
                "contentBase64": oversize_b64,
            })
        return _mcp_err(f"unexpected {name}")

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r_post = client.post("/drive/files/pull", json={"file": BIN_ID}, headers=_auth_headers())
    assert r_post.status_code == 413

    r_get = client.get(f"/drive/files/{BIN_ID}/content", headers=_auth_headers())
    assert r_get.status_code == 413


def test_pull_file_worker_too_large_error_returns_413():
    s = _settings(("work@company.test", "personal@gmail.com"))

    def handler(req: httpx.Request) -> httpx.Response:
        name, _ = _parse_mcp_call(req)
        if name == "get_file_metadata":
            return _mcp_ok({"id": BIN_ID, "name": "huge.zip", "mimeType": "application/zip"})
        if name == "drive_download_base64":
            return _mcp_err("File too large: 25000000 bytes")
        return _mcp_err(f"unexpected {name}")

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r = client.post("/drive/files/pull", json={"file": BIN_ID}, headers=_auth_headers())
    assert r.status_code == 413


# ---- 5. GET /health and GET /api/health with drive_gateway & content negotiation ----------


def test_health_endpoints_return_200_and_negotiate_html(monkeypatch: pytest.MonkeyPatch):
    _patch_health_deps(monkeypatch, worker_ok=True)
    s = _settings(("personal@gmail.com",))

    def handler(req: httpx.Request) -> httpx.Response:
        name, _ = _parse_mcp_call(req)
        if name == "get_file_metadata":
            return _mcp_ok({"id": "root", "name": "My Drive"})
        return _mcp_err(f"unexpected {name}")

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r_api = client.get("/api/health")
    assert r_api.status_code == 200
    body = r_api.json()
    assert body["status"] == "ok"
    assert body["checks"]["postgres"]["drive_files"] == 7
    assert body["checks"]["postgres"]["file_contents"] == 5
    assert body["checks"]["postgres"]["ingest_jobs"] == 12
    assert body["checks"]["drive_gateway"]["ok"] is True

    r_json = client.get("/health", headers={"Accept": "application/json"})
    assert r_json.status_code == 200
    assert r_json.json()["status"] == "ok"

    r_html = client.get("/health", headers={"Accept": "text/html"})
    assert r_html.status_code == 200
    assert "text/html" in r_html.headers["content-type"]
    assert "drive_gateway" in r_html.text
    assert 'class="dark"' in r_html.text


def test_health_flips_to_503_when_drive_gateway_fails(monkeypatch: pytest.MonkeyPatch):
    _patch_health_deps(monkeypatch, worker_ok=True)
    s = _settings(("personal@gmail.com",))

    def handler(req: httpx.Request) -> httpx.Response:
        return _mcp_err("Drive OAuth token expired")

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r_health = client.get("/health", headers={"Accept": "application/json"})
    assert r_health.status_code == 503
    assert r_health.json()["status"] == "fail"
    assert r_health.json()["checks"]["drive_gateway"]["ok"] is False

    r_api = client.get("/api/health")
    assert r_api.status_code == 503
    assert r_api.json()["checks"]["drive_gateway"]["ok"] is False

    r_html = client.get("/health", headers={"Accept": "text/html"})
    assert r_html.status_code == 503
    assert "FAIL" in r_html.text


def test_health_accept_q_values_and_vary_header(monkeypatch: pytest.MonkeyPatch):
    _patch_health_deps(monkeypatch, worker_ok=True)
    s = _settings(("personal@gmail.com",))

    def handler(req: httpx.Request) -> httpx.Response:
        return _mcp_ok({"id": "root"})

    app = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, handler))
    client = TestClient(app)

    r_q0 = client.get("/health", headers={"Accept": "text/html;q=0, application/json;q=1"})
    assert r_q0.status_code == 200
    assert "application/json" in r_q0.headers["content-type"]
    assert r_q0.headers.get("vary") == "Accept"

    r_q_html = client.get("/health", headers={"Accept": "text/html;q=0.9, application/json;q=0.8"})
    assert r_q_html.status_code == 200
    assert "text/html" in r_q_html.headers["content-type"]
    assert r_q_html.headers.get("vary") == "Accept"


def test_pull_file_pre_decode_size_and_invalid_base64():
    s = _settings(("personal@gmail.com",))
    download_called = False

    def oversize_meta_handler(req: httpx.Request) -> httpx.Response:
        nonlocal download_called
        name, _ = _parse_mcp_call(req)
        if name == "get_file_metadata":
            return _mcp_ok({"id": BIN_ID, "name": "huge.bin", "mimeType": "application/octet-stream", "size": MAX_DRIVE_BYTES + 1})
        download_called = True
        return _mcp_ok({})

    app1 = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, oversize_meta_handler))
    r_413 = TestClient(app1).post("/drive/files/pull", json={"file": BIN_ID}, headers=_auth_headers())
    assert r_413.status_code == 413
    assert not download_called

    def bad_b64_handler(req: httpx.Request) -> httpx.Response:
        name, _ = _parse_mcp_call(req)
        if name == "get_file_metadata":
            return _mcp_ok({"id": BIN_ID, "name": "bad.bin", "mimeType": "application/octet-stream", "size": 12})
        return _mcp_ok({"name": "bad.bin", "mimeType": "application/octet-stream", "contentBase64": "not!valid!base64!!!"})

    app2 = api.build_app(s, worker_factory=lambda st: _make_worker_client(st, bad_b64_handler))
    r_502 = TestClient(app2).post("/drive/files/pull", json={"file": BIN_ID}, headers=_auth_headers())
    assert r_502.status_code == 502
