"""Drive id parsing and the Drive/Docs WorkerClient methods. No database; the Worker is a mock transport."""
import base64
import json

import httpx
import pytest

from gws_ingest.config import Settings
from gws_ingest.drive import extract_drive_id
from gws_ingest.worker_client import WorkerClient, WorkerError

FID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"  # 38 chars, like a real id


@pytest.mark.parametrize("value", [
    FID,
    f"  {FID}  ",
    f"https://drive.google.com/drive/folders/{FID}",
    f"https://drive.google.com/drive/u/1/folders/{FID}?usp=sharing",
    f"https://docs.google.com/document/d/{FID}/edit",
    f"https://docs.google.com/document/d/{FID}/edit?tab=t.0",
    f"https://docs.google.com/spreadsheets/d/{FID}",
    f"https://drive.google.com/file/d/{FID}/view",
    f"https://drive.google.com/open?id={FID}",
    f"drive.google.com/open?usp=sharing&id={FID}",
])
def test_extract_drive_id_accepts(value):
    assert extract_drive_id(value) == FID


@pytest.mark.parametrize("value", [
    "", "   ", None, "short", "has spaces in it 1234567890123456789",
    "https://drive.google.com/drive/my-drive",
    "https://drive.google.com/open?id=tooshort",
    f"https://evil.example/drive/folders/{FID}",
    f"https://drive.google.com.evil.example/drive/folders/{FID}",
    "https://docs.google.com/document/d//edit",
])
def test_extract_drive_id_rejects(value):
    with pytest.raises(ValueError):
        extract_drive_id(value)


def settings(accounts=("a@x.test", "b@x.test")):
    return Settings("dsn", "http://worker", "key", "http://g", "t", "p", "m", 1024, tuple(accounts), 300, "k")


class FakeMcp:
    """Answers `code_mode_run` the way the Worker does. `handlers[tool](args) -> result` or raises WorkerError-ish dict."""

    def __init__(self, handlers):
        self.handlers, self.calls = handlers, []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        code = json.loads(request.content)["params"]["arguments"]["code"]
        name = code.split("tools.")[1].split("(")[0]
        args = json.loads(code[code.index("(") + 1: code.rindex(")")])
        self.calls.append((name, args))
        out = self.handlers[name](args)
        payload = out if isinstance(out, dict) and out.get("ok") is False else {"ok": True, "result": out}
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": payload}})


def client(handlers, **kw):
    m = FakeMcp(handlers)
    return WorkerClient(settings(**kw), httpx.Client(transport=httpx.MockTransport(m))), m


def denied(args):
    return {"ok": False, "error": "404 File not found"}


def test_list_folder_files_queries_the_folder_as_the_given_account():
    c, m = client({"search_files": lambda a: {"files": [{"id": "f1"}]}})
    out = c.list_folder_files(f"https://drive.google.com/drive/folders/{FID}", account="b@x.test")
    assert out == {"account": "b@x.test", "folder_id": FID, "files": [{"id": "f1"}]}
    (name, args), = m.calls
    assert name == "search_files" and args["as_user"] == "b@x.test"
    assert args["query"] == f"'{FID}' in parents and trashed = false"


def test_omitted_account_falls_back_through_gws_accounts_until_one_can_see_it():
    c, m = client({"search_files": lambda a: denied(a) if a["as_user"] == "a@x.test" else {"files": []}})
    out = c.list_folder_files(FID)
    assert out["account"] == "b@x.test"
    assert [a["as_user"] for _, a in m.calls] == ["a@x.test", "b@x.test"]


def test_every_account_failing_raises_instead_of_returning_empty():
    c, _ = client({"search_files": denied})
    with pytest.raises(WorkerError, match="404"):
        c.list_folder_files(FID)


def test_no_gws_accounts_uses_the_workers_default_identity_without_as_user():
    c, m = client({"search_files": lambda a: {"files": []}}, accounts=())
    assert c.list_folder_files(FID)["account"] is None
    assert "as_user" not in m.calls[0][1]


def test_pull_file_exports_a_google_doc_as_markdown_and_keeps_the_source_mime():
    md = "# Title\n\nbody"
    c, m = client({
        "get_file_metadata": lambda a: {"id": FID, "name": "Plan", "mimeType": "application/vnd.google-apps.document"},
        "drive_download_base64": lambda a: {"id": FID, "name": "Plan.md", "mimeType": "text/markdown", "exported": True,
                                            "md5Checksum": None, "modifiedTime": "2026-12-01T00:00:00Z",
                                            "contentBase64": base64.b64encode(md.encode()).decode()},
    })
    r = c.pull_file(f"https://docs.google.com/document/d/{FID}/edit", account="a@x.test")
    assert [n for n, _ in m.calls] == ["get_file_metadata", "drive_download_base64"]  # metadata first
    assert m.calls[1][1]["exportMimeType"] == "text/markdown" and m.calls[1][1]["fileId"] == FID
    assert r["source_mime_type"] == "application/vnd.google-apps.document"
    assert r["mime_type"] == "text/markdown" and r["text"] == md and r["content"] == md.encode() and r["exported"]


def test_pull_file_binary_is_downloaded_byte_exact_with_no_export_mime():
    raw = b"%PDF-1.7\x00\xff\xfe binary"
    c, m = client({
        "get_file_metadata": lambda a: {"id": FID, "name": "a.pdf", "mimeType": "application/pdf"},
        "drive_download_base64": lambda a: {"name": "a.pdf", "mimeType": "application/pdf", "exported": False,
                                            "md5Checksum": "abc", "contentBase64": base64.b64encode(raw).decode()},
    })
    r = c.pull_file(FID, account="a@x.test")
    assert "exportMimeType" not in m.calls[1][1]
    assert r["content"] == raw and r["text"] is None and r["md5"] == "abc" and r["size"] == len(raw)
    assert r["source_mime_type"] == r["mime_type"] == "application/pdf"


def test_pull_file_never_uses_docs_export():
    c, m = client({
        "get_file_metadata": lambda a: {"mimeType": "application/vnd.google-apps.document"},
        "drive_download_base64": lambda a: {"mimeType": "text/markdown", "contentBase64": ""},
    })
    c.pull_file(FID, account="a@x.test")
    assert all(n != "docs_export" for n, _ in m.calls)


def test_get_doc_ast_returns_tabs_and_names_the_account():
    c, m = client({"docs_get_json": lambda a: {"summary": {}, "tabs": [{"tabProperties": {"tabId": "t.0"}}]}})
    d = c.get_doc_ast(f"https://docs.google.com/document/d/{FID}/edit", account="a@x.test")
    assert d["tabs"][0]["tabProperties"]["tabId"] == "t.0" and d["account"] == "a@x.test"
    assert m.calls[0][1] == {"documentId": FID, "as_user": "a@x.test"}


def test_get_doc_ast_without_tabs_fails_loudly():
    c, _ = client({"docs_get_json": lambda a: {"summary": {}, "body": {"content": []}}})
    with pytest.raises(WorkerError, match="no tabs"):
        c.get_doc_ast(FID, account="a@x.test")


def test_malformed_reference_is_rejected_before_any_worker_call():
    c, m = client({"search_files": lambda a: {"files": []}})
    with pytest.raises(ValueError):
        c.list_folder_files("not a drive thing")
    assert m.calls == []
