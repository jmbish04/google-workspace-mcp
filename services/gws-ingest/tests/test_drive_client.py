"""Drive id parsing and the Drive/Docs WorkerClient methods. No database; the Worker is a mock transport."""
import base64
import hashlib
import json

import httpx
import pytest

from gws_ingest.config import Settings
from gws_ingest.drive import extract_drive_id
from gws_ingest.worker_client import PayloadTooLargeError, WorkerClient, WorkerError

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
    f"https://docs.google.com/forms/d/{FID}/edit",
    f"https://docs.google.com/forms/d/e/{FID}/viewform",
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


FOLDER = {"id": FID, "name": "Root", "mimeType": "application/vnd.google-apps.folder"}


def entry(id, name, mime="application/pdf", path=None, **kw):
    return {"id": id, "name": name, "mimeType": mime, "path": path or name, "hash": kw.get("hash"), "size": kw.get("size", 0),
            "modifiedTime": kw.get("modifiedTime"), "parents": kw.get("parents", [FID]), "trashed": kw.get("trashed", False),
            "isFolder": mime == "application/vnd.google-apps.folder"}


def tree(*entries, truncated=False):
    return {"rootId": FID, "entries": list(entries), "truncated": truncated}


def test_list_folder_files_walks_the_folder_as_the_given_account():
    c, m = client({"get_file_metadata": lambda a: FOLDER,
                   "drive_folder_tree": lambda a: tree(entry("f1", "a.pdf", hash="m1", size=9, modifiedTime="2026-12-01T00:00:00Z"))})
    out = c.list_folder_files(f"https://drive.google.com/drive/folders/{FID}", account="b@x.test", max_nodes=50)
    assert out == {"account": "b@x.test", "folder_id": FID, "truncated": False, "files": [{
        "id": "f1", "name": "a.pdf", "mimeType": "application/pdf", "md5Checksum": "m1", "size": 9,
        "modifiedTime": "2026-12-01T00:00:00Z", "parents": [FID], "path": "a.pdf", "isFolder": False}]}
    assert [n for n, _ in m.calls] == ["get_file_metadata", "drive_folder_tree"]  # visibility proven first
    assert m.calls[1][1] == {"folderId": FID, "maxNodes": 50, "as_user": "b@x.test"}


def test_an_empty_200_on_the_first_account_falls_back_instead_of_reporting_an_empty_folder():
    # Drive answers 200 {"files": []} for a folder the caller cannot see; that must not end the search.
    c, m = client({"get_file_metadata": lambda a: FOLDER,
                   "drive_folder_tree": lambda a: tree() if a["as_user"] == "a@x.test" else tree(entry("f1", "a.pdf"))})
    out = c.list_folder_files(FID)
    assert out["account"] == "b@x.test" and [f["id"] for f in out["files"]] == ["f1"]


def test_an_invisible_folder_on_the_first_account_falls_back():
    c, m = client({"get_file_metadata": lambda a: denied(a) if a["as_user"] == "a@x.test" else FOLDER,
                   "drive_folder_tree": lambda a: tree(entry("f1", "a.pdf"))})
    out = c.list_folder_files(FID)
    assert out["account"] == "b@x.test"
    assert [(n, a["as_user"]) for n, a in m.calls] == [
        ("get_file_metadata", "a@x.test"), ("get_file_metadata", "b@x.test"), ("drive_folder_tree", "b@x.test")]


def test_a_folder_empty_on_every_account_is_reported_empty_by_the_last():
    c, m = client({"get_file_metadata": lambda a: FOLDER, "drive_folder_tree": lambda a: tree()})
    out = c.list_folder_files(FID)
    assert out == {"account": "b@x.test", "folder_id": FID, "truncated": False, "files": []}
    assert len([n for n, _ in m.calls if n == "drive_folder_tree"]) == 2


def test_an_empty_first_account_is_kept_when_the_last_account_cannot_see_the_folder():
    c, _ = client({"get_file_metadata": lambda a: FOLDER if a["as_user"] == "a@x.test" else denied(a),
                   "drive_folder_tree": lambda a: tree()})
    assert c.list_folder_files(FID)["account"] == "a@x.test"


def test_every_account_failing_raises_instead_of_returning_empty():
    c, _ = client({"get_file_metadata": denied})
    with pytest.raises(WorkerError, match="404"):
        c.list_folder_files(FID)


def test_list_folder_files_filters_folders_trashed_and_mime_types_and_reports_truncation():
    sub = entry("d1", "Sub", "application/vnd.google-apps.folder")
    walked = tree(sub, entry("f1", "a.pdf", path="Sub/a.pdf", parents=["d1"]), entry("f2", "b.png", "image/png"),
                  entry("f3", "gone.pdf", trashed=True), truncated=True)
    c, _ = client({"get_file_metadata": lambda a: FOLDER, "drive_folder_tree": lambda a: walked})
    out = c.list_folder_files(FID, account="a@x.test")
    assert [f["id"] for f in out["files"]] == ["f1", "f2"] and out["truncated"] is True
    assert out["files"][0]["path"] == "Sub/a.pdf" and out["files"][0]["parents"] == ["d1"]
    assert [f["id"] for f in c.list_folder_files(FID, account="a@x.test", include_folders=True)["files"]] == ["d1", "f1", "f2"]
    assert [f["id"] for f in c.list_folder_files(FID, account="a@x.test", mime_types=["image/png"])["files"]] == ["f2"]


def test_list_folder_files_refuses_a_file_and_a_bad_max_nodes():
    c, m = client({"get_file_metadata": lambda a: {"id": FID, "mimeType": "application/pdf"}})
    with pytest.raises(ValueError, match="not a folder"):
        c.list_folder_files(FID, account="a@x.test")
    with pytest.raises(ValueError):
        c.list_folder_files(FID, max_nodes=0)


def test_no_gws_accounts_uses_the_workers_default_identity_without_as_user():
    c, m = client({"get_file_metadata": lambda a: FOLDER, "drive_folder_tree": lambda a: tree()}, accounts=())
    assert c.list_folder_files(FID)["account"] is None
    assert all("as_user" not in a for _, a in m.calls)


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
    assert r["delivered_mime_type"] == r["mime_type"] == "text/markdown"
    assert r["text"] == md and r["content"] == md.encode() and r["exported"]
    assert r["name"] == "Plan"  # the Drive name, not the export filename "Plan.md"
    assert r["sha256"] == hashlib.sha256(md.encode()).hexdigest()
    assert "doc_ast" not in r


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


def test_pull_file_export_mime_type_and_doc_ast():
    c, m = client({
        "get_file_metadata": lambda a: {"name": "Plan", "mimeType": "application/vnd.google-apps.document"},
        "drive_download_base64": lambda a: {"name": "Plan.txt", "mimeType": "text/plain", "exported": True, "contentBase64": ""},
        "docs_get_json": lambda a: {"tabs": [{"tabProperties": {"tabId": "t.0"}}]},
    })
    r = c.pull_file(FID, export_mime_type="text/plain", include_doc_ast=True, account="a@x.test")
    assert m.calls[1][1]["exportMimeType"] == "text/plain"
    assert r["doc_ast"]["tabs"][0]["tabProperties"]["tabId"] == "t.0" and m.calls[2] == ("docs_get_json", {"documentId": FID, "as_user": "a@x.test"})


def test_pull_file_doc_ast_is_skipped_for_a_non_doc():
    c, m = client({
        "get_file_metadata": lambda a: {"name": "a.pdf", "mimeType": "application/pdf"},
        "drive_download_base64": lambda a: {"mimeType": "application/pdf", "contentBase64": ""},
    })
    assert "doc_ast" not in c.pull_file(FID, include_doc_ast=True, account="a@x.test")
    assert [n for n, _ in m.calls] == ["get_file_metadata", "drive_download_base64"]


def test_pull_file_too_large_raises_payload_too_large_without_trying_other_accounts():
    c, m = client({
        "get_file_metadata": lambda a: {"name": "big.pdf", "mimeType": "application/pdf"},
        "drive_download_base64": lambda a: {"ok": False, "error": "File too large (20000000 bytes); max 15728640."},
    })
    with pytest.raises(PayloadTooLargeError, match="File too large"):
        c.pull_file(FID)
    assert [a["as_user"] for n, a in m.calls if n == "drive_download_base64"] == ["a@x.test"]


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
