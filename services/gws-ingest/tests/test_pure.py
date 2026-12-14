from gws_ingest import jobs
from gws_ingest.chunking import chunk_text
from gws_ingest.rules import MailFacts, decide, drive_rules_for_account, matches

F = MailFacts(sender="Eloisa <eloisa@iproofing.test>", to="owner@mailbox.test", subject="COI for the roof", body="certificate of insurance attached", labels=["INBOX"])


def rule(i, cond, act, prio=100, enabled=True, target="gmail"):
    return {"id": i, "enabled": enabled, "priority": prio, "target": target, "conditions": cond, "actions": act}


def test_empty_conditions_match_nothing():
    assert not matches({}, F)
    assert decide([rule(1, {}, {"embed": True})], F).matched_rule_ids == []


def test_conditions_are_anded_lists_are_ored():
    assert matches({"from": ["iproofing.test", "other"], "subjectContains": ["COI"]}, F)
    assert not matches({"from": ["iproofing.test"], "subjectContains": ["invoice"]}, F)
    assert matches({"labels": ["inbox"]}, F)  # case-insensitive
    assert not matches({"labels": ["SENT"]}, F)


def test_actions_merge_in_priority_order_and_later_cannot_turn_off():
    rules = [
        rule(2, {"from": ["iproofing"]}, {"embed": False, "extractAttachments": True, "projectKey": "mr-roofing"}, prio=20),
        rule(1, {"subjectContains": ["coi"]}, {"embed": True, "addLabels": ["coi"]}, prio=10),
    ]
    d = decide(rules, F)
    assert d.matched_rule_ids == [1, 2]
    assert d.embed and d.extract_attachments and d.project_key == "mr-roofing" and d.add_labels == ["coi"]


def test_disabled_and_drive_rules_are_ignored():
    assert decide([rule(1, {"from": ["iproofing"]}, {"embed": True}, enabled=False)], F).matched_rule_ids == []
    assert decide([rule(1, {"from": ["iproofing"]}, {"embed": True}, target="drive")], F).matched_rule_ids == []


def test_chunking():
    assert chunk_text("") == [] and chunk_text("short") == ["short"]
    text = ("Sentence number one is here. " * 200).strip()
    cs = chunk_text(text, max_chars=500, overlap=50)
    assert len(cs) > 5 and all(len(c) <= 500 for c in cs)
    assert "".join(cs).replace(" ", "").count("Sentencenumberone") >= 200  # nothing dropped


def test_drive_rules_for_account_filters_normalizes_and_orders():
    fid = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"
    doc = "2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789"
    rules = [
        rule(1, {"from": ["a@b.com"]}, {"embed": True}, target="gmail"),
        rule(2, {"folderIds": [f"https://drive.google.com/drive/folders/{fid}"]}, {"projectKey": "core-resumes", "maestroIssueId": 42}, prio=20, target="drive"),
        rule(3, {"account": "other@gmail.com", "fileIds": [doc]}, {}, prio=10, target="drive"),
        rule(4, {"fileId": f"https://docs.google.com/document/d/{doc}/edit"}, {"projectKey": "p2"}, prio=5, target="drive"),
        rule(5, {"folderIds": [fid]}, {}, prio=1, enabled=False, target="drive"),
    ]
    got = drive_rules_for_account(rules, "me@gmail.com")
    assert [t.rule_id for t in got] == [4, 2]
    assert got[0].file_ids == [doc] and got[0].project_key == "p2"
    assert got[1].folder_ids == [fid] and got[1].maestro_issue_id == 42


def test_drive_job_handlers_registered():
    assert {"embed_message", "extract_attachment", "embed_content", "drive_pull", "index_drive_file"} <= set(jobs.HANDLERS.keys())


def test_unscoped_drive_rule_only_runs_on_primary_account(monkeypatch):
    from gws_ingest import main, poller
    from gws_ingest.config import Settings

    fid = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"
    s = Settings("postgresql://unused", "http://x", "k", "http://x", "t", "p", "m", 4, ("a1@co.test", "a2@gmail.com"), 300, "k")
    enqueued: list[tuple[str, str | None]] = []

    class _FakeConn:
        def execute(self, *a, **kw):
            return self

        def close(self):
            pass

    class _FakeWorker:
        def list_recent_thread_ids(self, since, account=None, limit=100):
            return []

    monkeypatch.setattr(main.store, "connect", lambda dsn: _FakeConn())
    monkeypatch.setattr(poller.store, "account_id", lambda conn, email: 1 if email == "a1@co.test" else 2)
    monkeypatch.setattr(poller.store, "get_cursor", lambda conn, acc: 1000)
    monkeypatch.setattr(poller.store, "set_cursor", lambda *a, **kw: None)
    monkeypatch.setattr(poller.store, "load_rules", lambda conn: [rule(1, {"folderIds": [fid]}, {}, target="drive")])
    monkeypatch.setattr(
        poller.store,
        "enqueue_drive_pull",
        lambda conn, acc, **kw: enqueued.append((acc, kw.get("folder_id"))) or True,
    )

    out = main.poll_all(s, _FakeWorker())
    assert len(out) == 2
    assert enqueued == [("a1@co.test", fid)]


def test_drive_rules_skip_malformed_ids_and_invalid_issue_id():
    fid = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"
    rules = [
        rule(1, {"folderIds": ["bad-id"]}, {"maestroIssueId": 99}, prio=1, target="drive"),
        rule(2, {"folderIds": ["bad-id", fid]}, {"maestroIssueId": "not-an-int"}, prio=2, target="drive"),
    ]
    got = drive_rules_for_account(rules, "me@gmail.com")
    assert len(got) == 1
    assert got[0].rule_id == 2
    assert got[0].folder_ids == [fid]
    assert got[0].maestro_issue_id is None


def test_poll_all_with_empty_accounts_returns_empty():
    from gws_ingest import main
    from gws_ingest.config import Settings

    s = Settings("postgresql://unused", "http://x", "k", "http://x", "t", "p", "m", 4, (), 300, "k")
    assert main.poll_all(s, None) == []  # type: ignore[arg-type]


def test_drive_pull_passes_max_depth_and_filters_deep_entries(monkeypatch):
    import httpx
    from gws_ingest.config import Settings
    from gws_ingest.worker_client import MAX_FOLDER_DEPTH, WorkerClient

    fid = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"
    f_ok = "2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789"
    f_deep = "3CdEfGhIjKlMnOpQrStUvWxYz_0123456789"
    s = Settings("postgresql://unused", "https://w.test", "k", "https://g.test", "t", "p", "m", 4, ("me@gmail.com",), 300, "k")
    pulled: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        import json as _json
        code = _json.loads(req.content)["params"]["arguments"]["code"]
        if "get_file_metadata" in code:
            if fid in code:
                return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": {"id": fid, "mimeType": "application/vnd.google-apps.folder"}}})
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": {"id": f_ok, "name": "ok.pdf", "mimeType": "application/pdf"}}})
        if "drive_folder_tree" in code:
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": {
                "entries": [
                    {"id": f_ok, "name": "ok.pdf", "mimeType": "application/pdf", "path": "a/b/c/d/ok.pdf", "isFolder": False},
                    {"id": f_deep, "name": "deep.pdf", "mimeType": "application/pdf", "path": "a/b/c/d/e/deep.pdf", "isFolder": False},
                ],
                "truncated": False,
            }}})
        if "drive_download_base64" in code:
            import base64 as _b64
            pulled.append(code)
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": {"mimeType": "application/pdf", "contentBase64": _b64.b64encode(b"%PDF").decode()}}})
        raise AssertionError(code)

    w = WorkerClient(s, client=httpx.Client(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(jobs.store, "account_id", lambda conn, acc: 1)
    monkeypatch.setattr(jobs.store, "upsert_drive_file", lambda *a, **kw: {"drive_file_pk": 11})
    monkeypatch.setattr(jobs.store, "enqueue_drive_file", lambda *a, **kw: True)

    assert MAX_FOLDER_DEPTH == 5
    jobs.drive_pull(None, s, {"id": 1, "folder_id": fid, "account": "me@gmail.com"}, worker=w)  # type: ignore[arg-type]
    assert len(pulled) == 1
    assert f_ok in pulled[0] and f_deep not in pulled[0]


def test_index_drive_file_does_not_mark_binary_without_text_indexed(monkeypatch):
    from gws_ingest.config import Settings

    s = Settings("postgresql://unused", "http://x", "k", "http://x", "t", "p", "m", 4, (), 300, "k")
    updates: list[str] = []

    class _Cur:
        def __init__(self, row):
            self._row = row

        def fetchone(self):
            return self._row

    class _Conn:
        def __init__(self, row):
            self._row = row

        def execute(self, sql, params=None):
            if sql.startswith("update gws.drive_files set indexed=true"):
                updates.append(sql)
            return _Cur(self._row)

    res_bin = jobs.index_drive_file(_Conn({"id": 1, "content_id": 2, "extracted_text": None}), s, {"drive_file_id": 1})  # type: ignore[arg-type]
    assert res_bin == {"status": "stored_without_text", "indexed": False}
    assert updates == []

    monkeypatch.setattr(jobs, "_embed_content_if_needed", lambda *a: None)
    res_txt = jobs.index_drive_file(_Conn({"id": 1, "content_id": 2, "extracted_text": "hello"}), s, {"drive_file_id": 1})  # type: ignore[arg-type]
    assert res_txt == {"status": "indexed", "indexed": True}
    assert len(updates) == 1
