"""Runs against the real Postgres (GWS_TEST_PG_DSN, schema gws applied). Skipped otherwise."""
import json
import os
import threading

import pytest

from gws_ingest import jobs, poller, store
from gws_ingest.config import Settings

DSN = os.environ.get("GWS_TEST_PG_DSN")
pytestmark = pytest.mark.skipif(not DSN, reason="GWS_TEST_PG_DSN not set")

EMAIL = "svc-test@mailbox.test"
EMAIL2 = "svc-test2@mailbox.test"


class FakeWorker:
    """Stands in for the Worker: 'indexes' a thread by writing the rows the Worker would write."""

    def __init__(self, conn, acc):
        self.conn, self.acc, self.calls = conn, acc, []

    def list_recent_thread_ids(self, since, account=None, limit=100):
        return ["TT1"]

    def index_thread(self, t, account=None, attachments=False):
        self.calls.append(("thread", t))
        th = self.conn.execute("insert into gws.gmail_threads (account_id, gmail_thread_id, subject) values (%s,%s,'COI') "
                               "on conflict (account_id, gmail_thread_id) do update set subject='COI' returning id", (self.acc, t)).fetchone()["id"]
        for mid, body in (("a1", "Please send the certificate of insurance"), ("a2", "unrelated lunch plans")):
            self.conn.execute(
                "insert into gws.gmail_messages (thread_id, account_id, gmail_thread_id, gmail_message_id, subject, body_text, headers, label_ids) "
                "values (%s,%s,%s,%s,'COI',%s,%s::jsonb, array['INBOX']) on conflict (account_id, gmail_message_id) do nothing",
                (th, self.acc, t, mid, body, json.dumps({"from": "Eloisa <e@iproofing.test>" if mid == "a1" else "Pal <p@friends.test>"})),
            )
        mpk = self.conn.execute("select id from gws.gmail_messages where account_id=%s and gmail_message_id='a1'", (self.acc,)).fetchone()["id"]
        self.conn.execute("insert into gws.gmail_attachments (message_id, gmail_part_id, filename, mime_type) values (%s,'1','coi.pdf','application/pdf') "
                          "on conflict do nothing", (mpk,))

    def tool(self, name, args):
        self.calls.append((name, args))
        return {}


@pytest.fixture()
def conn():
    c = store.connect(DSN)
    yield c
    acc = c.execute("select id from gws.accounts where email=%s", (EMAIL,)).fetchone()
    c.execute("delete from gws.ingest_jobs where account in (%s, %s)", (EMAIL, EMAIL2))
    if acc:
        c.execute("delete from gws.drive_files where account_id=%s", (acc["id"],))  # cascades its ingest_jobs
        c.execute("delete from gws.ingest_jobs where message_id in (select id from gws.gmail_messages where account_id=%s)", (acc["id"],))
        c.execute("delete from gws.ingest_jobs where attachment_id in (select a.id from gws.gmail_attachments a join gws.gmail_messages m on m.id=a.message_id where m.account_id=%s)", (acc["id"],))
        c.execute("delete from gws.ingest_rule_hits where rule_id in (select id from gws.ingest_rules where name like 'svc-test%%')")
        c.execute("delete from gws.ingest_rules where name like 'svc-test%%'")
        c.execute("delete from gws.gmail_threads where account_id=%s", (acc["id"],))
        c.execute("delete from gws.sync_cursors where account_id=%s", (acc["id"],))
        c.execute("delete from gws.accounts where id=%s", (acc["id"],))
    c.execute("delete from gws.file_contents where extracted_text like 'svc-test%%' or mime_type='application/x-svc-test'")
    c.execute("delete from app.projects where key='svc-test-proj'")
    c.close()


def settings():
    return Settings(DSN, "http://x", "k", "http://x", "t", "p", "m", 1024, (EMAIL,), 300, "k")


def test_poll_applies_rules_queues_dedupes_and_advances_cursor(conn):
    acc = store.account_id(conn, EMAIL)
    conn.execute("insert into app.projects (key, name) values ('svc-test-proj','T')")
    conn.execute("insert into gws.ingest_rules (name, target, conditions, actions) values ('svc-test', 'gmail', %s::jsonb, %s::jsonb)",
                 (json.dumps({"from": ["iproofing.test"]}), json.dumps({"embed": True, "extractAttachments": True, "projectKey": "svc-test-proj"})))
    w = FakeWorker(conn, acc)
    out = poller.poll_account(conn, settings(), w, EMAIL)
    assert out["threads"] == 1 and out["embed_message"] == 1 and out["extract_attachment"] == 1 and out["errors"] == 0
    # only the matching message is routed; the lunch message is stored but not embedded
    kinds = conn.execute("select kind::text k, count(*) n from gws.ingest_jobs j join gws.gmail_messages m on m.id=j.message_id "
                         "where m.account_id=%s group by 1", (acc,)).fetchall()
    assert [(r["k"], r["n"]) for r in kinds] == [("embed_message", 1)]
    assert conn.execute("select count(*) n from gws.ingest_rule_hits").fetchone()["n"] >= 1
    assert conn.execute("select count(*) n from app.project_threads pt join app.projects p on p.id=pt.project_id where p.key='svc-test-proj'").fetchone()["n"] == 1
    assert store.get_cursor(conn, acc) is not None
    # second poll: identical jobs are not queued twice
    again = poller.poll_account(conn, settings(), w, EMAIL)
    assert again["embed_message"] == 0 and again["extract_attachment"] == 0


def test_failed_thread_keeps_cursor_for_retry(conn):
    acc = store.account_id(conn, EMAIL)
    store.set_cursor(conn, acc)
    before = store.get_cursor(conn, acc)

    class Boom(FakeWorker):
        def index_thread(self, *a, **k):
            raise RuntimeError("gmail 500")

    out = poller.poll_account(conn, settings(), Boom(conn, acc), EMAIL)
    assert out["errors"] == 1
    assert store.get_cursor(conn, acc) == before
    assert conn.execute("select status from gws.sync_cursors where account_id=%s", (acc,)).fetchone()["status"] == "partial"


def test_queue_claims_each_job_once_under_contention_and_retries_with_backoff(conn):
    acc = store.account_id(conn, EMAIL)
    th = conn.execute("insert into gws.gmail_threads (account_id, gmail_thread_id) values (%s,'TQ') returning id", (acc,)).fetchone()["id"]
    ids = []
    for i in range(6):
        mid = conn.execute("insert into gws.gmail_messages (thread_id, account_id, gmail_thread_id, gmail_message_id) values (%s,%s,'TQ',%s) returning id", (th, acc, f"q{i}")).fetchone()["id"]
        store.enqueue(conn, "embed_message", message_id=mid)
    claimed: list[int] = []
    lock = threading.Lock()

    def grab(name):
        c = store.connect(DSN)
        for j in store.claim(c, name, limit=3):
            with lock:
                claimed.append(j["id"])
        c.close()

    ts = [threading.Thread(target=grab, args=(f"w{i}",)) for i in range(4)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(claimed) == 6 and len(set(claimed)) == 6  # no job handed to two workers
    job = conn.execute("select id, attempts from gws.ingest_jobs where id=%s", (claimed[0],)).fetchone()
    store.finish(conn, job["id"], "boom", attempts=job["attempts"])
    r = conn.execute("select status::text s, run_after > now() as later from gws.ingest_jobs where id=%s", (job["id"],)).fetchone()
    assert r["s"] == "queued" and r["later"]
    conn.execute("update gws.ingest_jobs set status='running' where id=%s", (job["id"],))  # claimed again
    store.finish(conn, job["id"], "boom", attempts=4)
    assert conn.execute("select status::text s from gws.ingest_jobs where id=%s", (job["id"],)).fetchone()["s"] == "error"


def test_embed_message_and_search_roundtrip_with_fake_vectors(conn, monkeypatch):
    acc = store.account_id(conn, EMAIL)
    th = conn.execute("insert into gws.gmail_threads (account_id, gmail_thread_id) values (%s,'TE') returning id", (acc,)).fetchone()["id"]
    mpk = conn.execute("insert into gws.gmail_messages (thread_id, account_id, gmail_thread_id, gmail_message_id, subject, body_text) "
                       "values (%s,%s,'TE','e1','Roof COI','certificate of insurance lists the wrong insured') returning id", (th, acc)).fetchone()["id"]

    def fake_embed(s, texts, client=None):
        return [[1.0 if "insur" in t.lower() else 0.0] + [0.0] * 1023 for t in texts]

    monkeypatch.setattr(jobs, "embed", fake_embed)
    jobs.embed_message(conn, settings(), {"message_id": mpk})
    row = conn.execute("select count(*) n, bool_and(tsv is not null) t, bool_and(embedding is not null) e from gws.content_chunks where message_id=%s", (mpk,)).fetchone()
    assert row["n"] == 1 and row["t"] and row["e"]
    from gws_ingest.guardian import vec_literal

    hits = store.search(conn, vec_literal(fake_embed(None, ["insurance"])[0]), "insured", 5)
    assert hits and hits[0]["gmail_message_id"] == "e1"
    assert store.search(conn, vec_literal(fake_embed(None, ["insurance"])[0]), "zzzznomatch", 5)[0]["gmail_message_id"] == "e1"  # semantic-only still finds it


def _age(conn, job_id, days):
    conn.execute("update gws.ingest_jobs set locked_at = now() - make_interval(days => %s), created_at = now() - make_interval(days => %s) where id=%s", (days, days, job_id))


def test_upsert_drive_file_stores_identical_content_once_and_keeps_the_google_mime(conn):
    acc = store.account_id(conn, EMAIL)
    gdoc = "application/vnd.google-apps.document"
    a = store.upsert_drive_file(conn, acc, "svc-test-file-a", "svc-test # same markdown", name="Plan", mime_type=gdoc,
                                content_mime_type="text/markdown", extraction_method="plain")
    b = store.upsert_drive_file(conn, acc, "svc-test-file-b", "svc-test # same markdown", name="Copy of Plan", mime_type=gdoc,
                                content_mime_type="text/markdown")
    assert not a["deduped"] and b["deduped"]
    assert a["content_id"] == b["content_id"] and a["drive_file_pk"] != b["drive_file_pk"]
    assert conn.execute("select count(*) n from gws.file_contents where sha256=%s", (a["sha256"],)).fetchone()["n"] == 1
    fc = conn.execute("select mime_type, extracted_text, size_bytes from gws.file_contents where id=%s", (a["content_id"],)).fetchone()
    assert fc["mime_type"] == "text/markdown" and fc["extracted_text"].startswith("svc-test") and fc["size_bytes"] == len("svc-test # same markdown")
    df = conn.execute("select mime_type from gws.drive_files where id=%s", (a["drive_file_pk"],)).fetchone()
    assert df["mime_type"] == gdoc  # the file's own type, not the export's

    # same (account, file id) again: updates in place, new content re-points it, a missing field keeps its old value
    again = store.upsert_drive_file(conn, acc, "svc-test-file-a", "svc-test # edited", name=None)
    assert again["drive_file_pk"] == a["drive_file_pk"] and again["content_id"] != a["content_id"]
    row = conn.execute("select name, mime_type, content_id from gws.drive_files where id=%s", (a["drive_file_pk"],)).fetchone()
    assert row["name"] == "Plan" and row["mime_type"] == gdoc and row["content_id"] == again["content_id"]
    assert conn.execute("select count(*) n from gws.drive_files where account_id=%s", (acc,)).fetchone()["n"] == 2


def test_upsert_drive_file_hashes_raw_bytes_and_leaves_no_text(conn):
    acc = store.account_id(conn, EMAIL)
    raw = b"%PDF-1.7 svc-test \x00\xff"
    r = store.upsert_drive_file(conn, acc, "svc-test-bin", raw, mime_type="application/x-svc-test")
    import hashlib

    assert r["sha256"] == hashlib.sha256(raw).hexdigest()
    assert conn.execute("select extracted_text from gws.file_contents where id=%s", (r["content_id"],)).fetchone()["extracted_text"] is None


def test_enqueue_drive_file_dedupes_and_cascades_on_delete(conn):
    acc = store.account_id(conn, EMAIL)
    f = store.upsert_drive_file(conn, acc, "svc-test-q", "svc-test q", mime_type="text/plain")["drive_file_pk"]
    assert store.enqueue_drive_file(conn, f, maestro_issue_id=100005792) is True
    assert store.enqueue_drive_file(conn, f) is False  # already queued
    j = conn.execute("select kind::text k, maestro_issue_id i, maestro_project_key p from gws.ingest_jobs where drive_file_id=%s", (f,)).fetchone()
    assert (j["k"], j["i"], j["p"]) == ("index_drive_file", 100005792, "google-workspace-mcp")
    conn.execute("delete from gws.drive_files where id=%s", (f,))
    assert conn.execute("select count(*) n from gws.ingest_jobs where drive_file_id=%s", (f,)).fetchone()["n"] == 0


def test_drive_pull_enqueue_validates_dedupes_and_claims_only_its_own_kind(conn):
    with pytest.raises(ValueError):
        store.enqueue_drive_pull(conn, EMAIL)  # neither
    with pytest.raises(ValueError):
        store.enqueue_drive_pull(conn, EMAIL, folder_id="F", file_id="G")  # both
    with pytest.raises(ValueError):
        store.enqueue_drive_pull(conn, "", folder_id="F")
    assert store.enqueue_drive_pull(conn, EMAIL, folder_id="svc-test-folder", maestro_issue_id=100005792) is True
    assert store.enqueue_drive_pull(conn, EMAIL, folder_id="svc-test-folder") is False
    assert store.enqueue_drive_pull(conn, EMAIL, file_id="svc-test-folder") is True  # same id as a FILE is a different pull

    # an unrelated queued job of another kind must not be taken by the drive_pull claim
    acc = store.account_id(conn, EMAIL)
    th = conn.execute("insert into gws.gmail_threads (account_id, gmail_thread_id) values (%s,'TD') returning id", (acc,)).fetchone()["id"]
    mid = conn.execute("insert into gws.gmail_messages (thread_id, account_id, gmail_thread_id, gmail_message_id) values (%s,%s,'TD','d1') returning id", (th, acc)).fetchone()["id"]
    store.enqueue(conn, "embed_message", message_id=mid)

    got = store.claim_drive_pulls(conn, "w1", limit=10)
    mine = [g for g in got if g["account"] == EMAIL]
    assert len(mine) == 2 and {g["kind"] for g in got} == {"drive_pull"}
    one = next(g for g in mine if g["folder_id"])
    assert one["folder_id"] == "svc-test-folder" and one["file_id"] is None and one["maestro_issue_id"] == 100005792 and one["attempts"] == 1
    assert conn.execute("select status::text s from gws.ingest_jobs where message_id=%s", (mid,)).fetchone()["s"] == "queued"
    assert store.claim_drive_pulls(conn, "w2", limit=10) == []  # nothing left to take twice


def test_drive_pull_complete_and_fail(conn):
    acc = store.account_id(conn, EMAIL)
    f = store.upsert_drive_file(conn, acc, "svc-test-done", "svc-test done")["drive_file_pk"]
    store.enqueue_drive_pull(conn, EMAIL, file_id="svc-test-done")
    store.enqueue_drive_pull(conn, EMAIL, file_id="svc-test-bad")
    jobs_ = {j["file_id"]: j for j in store.claim_drive_pulls(conn, "w1", limit=10) if j["account"] == EMAIL}
    store.complete_drive_pull(conn, jobs_["svc-test-done"]["id"], drive_file_id=f)
    r = conn.execute("select status::text s, drive_file_id d, locked_by lb from gws.ingest_jobs where id=%s", (jobs_["svc-test-done"]["id"],)).fetchone()
    assert (r["s"], r["d"], r["lb"]) == ("done", f, None)

    bad = jobs_["svc-test-bad"]
    store.fail_drive_pull(conn, bad["id"], "403 no access", attempts=bad["attempts"])
    r = conn.execute("select status::text s, error e, run_after > now() later from gws.ingest_jobs where id=%s", (bad["id"],)).fetchone()
    assert r["s"] == "queued" and r["e"] == "403 no access" and r["later"]  # backoff, not dropped
    conn.execute("update gws.ingest_jobs set status='running' where id=%s", (bad["id"],))  # claimed again
    store.fail_drive_pull(conn, bad["id"], "403 no access", attempts=4)
    assert conn.execute("select status::text s from gws.ingest_jobs where id=%s", (bad["id"],)).fetchone()["s"] == "error"


def test_purge_completed_jobs_keeps_everything_but_old_done_rows(conn):
    ids = {}
    for name in ("old_done", "new_done", "old_error", "old_queued"):
        store.enqueue_drive_pull(conn, EMAIL, file_id=f"svc-test-{name}")
        ids[name] = conn.execute("select id from gws.ingest_jobs where account=%s and file_id=%s", (EMAIL, f"svc-test-{name}")).fetchone()["id"]
    conn.execute("update gws.ingest_jobs set status='done' where id in (%s,%s)", (ids["old_done"], ids["new_done"]))
    conn.execute("update gws.ingest_jobs set status='error' where id=%s", (ids["old_error"],))
    _age(conn, ids["old_done"], 31)
    _age(conn, ids["new_done"], 29)
    _age(conn, ids["old_error"], 90)
    _age(conn, ids["old_queued"], 90)
    store.purge_completed_jobs(conn)  # default 30 days; other tests' rows are not ours to count
    left = {r["file_id"] for r in conn.execute("select file_id from gws.ingest_jobs where account=%s", (EMAIL,)).fetchall()}
    assert left == {"svc-test-new_done", "svc-test-old_error", "svc-test-old_queued"}
    assert store.purge_completed_jobs(conn) == 0  # idempotent
    with pytest.raises(ValueError):
        store.purge_completed_jobs(conn, retention_days=0)


def test_upsert_drive_file_fills_missing_text_on_a_content_hash_conflict(conn):
    acc = store.account_id(conn, EMAIL)
    body = "svc-test same bytes, text arrives second"
    first = store.upsert_drive_file(conn, acc, "svc-test-fill-a", body.encode(), mime_type="text/plain")
    assert conn.execute("select extracted_text from gws.file_contents where id=%s", (first["content_id"],)).fetchone()["extracted_text"] is None
    second = store.upsert_drive_file(conn, acc, "svc-test-fill-b", body, mime_type="text/plain", extraction_method="plain")
    assert second["deduped"] and second["content_id"] == first["content_id"]
    fc = conn.execute("select extracted_text, extraction_method::text m from gws.file_contents where id=%s", (first["content_id"],)).fetchone()
    assert (fc["extracted_text"], fc["m"]) == (body, "plain")
    # an existing text is never overwritten by a later conflict
    store.upsert_drive_file(conn, acc, "svc-test-fill-c", body, mime_type="text/plain", extraction_method="ocr")
    assert conn.execute("select extraction_method::text m from gws.file_contents where id=%s", (first["content_id"],)).fetchone()["m"] == "plain"


def test_enqueue_drive_file_records_the_given_maestro_project_key(conn):
    acc = store.account_id(conn, EMAIL)
    f = store.upsert_drive_file(conn, acc, "svc-test-pk", "svc-test pk", mime_type="text/plain")["drive_file_pk"]
    assert store.enqueue_drive_file(conn, f, maestro_issue_id=100005792, maestro_project_key="svc-test-project") is True
    assert conn.execute("select maestro_project_key p from gws.ingest_jobs where drive_file_id=%s", (f,)).fetchone()["p"] == "svc-test-project"


def test_the_main_loop_claim_never_takes_drive_jobs_it_has_no_handler_for(conn):
    acc = store.account_id(conn, EMAIL)
    store.enqueue_drive_pull(conn, EMAIL, file_id="svc-test-unhandled")
    f = store.upsert_drive_file(conn, acc, "svc-test-unhandled-f", "svc-test unhandled", mime_type="text/plain")["drive_file_pk"]
    store.enqueue_drive_file(conn, f)
    ours = conn.execute("select id from gws.ingest_jobs where account=%s or drive_file_id=%s", (EMAIL, f)).fetchall()
    assert len(ours) == 2
    assert "drive_pull" in jobs.HANDLERS and "index_drive_file" in jobs.HANDLERS
    mail_only = ("embed_message", "extract_attachment", "embed_content")
    for _ in range(50):  # drain only mail kinds; drive rows must remain untouched
        if not store.claim(conn, "svc-test-loop", limit=100, kinds=mail_only):
            break
    r = conn.execute("select count(*) filter (where status='queued') q, count(*) n from gws.ingest_jobs where id = any(%s)",
                     ([o["id"] for o in ours],)).fetchone()
    assert r["q"] == r["n"] == 2  # still queued, attempts untouched
    assert store.claim(conn, "svc-test-loop", kinds=()) == []
    conn.execute("update gws.ingest_jobs set status='queued', locked_by=null, attempts=greatest(attempts-1,0) where locked_by='svc-test-loop'")


def test_drive_pull_dedupe_is_per_account_and_the_claim_returns_the_queued_account(conn):
    """The same folder/file queued under two accounts is two pulls; each claim carries its own account."""
    assert store.enqueue_drive_pull(conn, EMAIL, file_id="svc-test-shared") is True
    assert store.enqueue_drive_pull(conn, EMAIL2, file_id="svc-test-shared") is True  # other account: not a duplicate
    assert store.enqueue_drive_pull(conn, EMAIL2, file_id="svc-test-shared") is False
    got = [j for j in store.claim_drive_pulls(conn, "w1", limit=50) if j["file_id"] == "svc-test-shared"]
    assert sorted(j["account"] for j in got) == sorted([EMAIL, EMAIL2])


def _status(conn, job_id):
    return conn.execute(
        "select status::text s, locked_by lb, error e, drive_file_id d from gws.ingest_jobs where id=%s", (job_id,)
    ).fetchone()


@pytest.mark.parametrize("kind", ["folder_pull", "file_pull", "index_drive_file"])
def test_concurrent_duplicate_enqueues_coalesce(conn, kind):
    """The second enqueue starts while the first is still uncommitted, so a check-then-insert cannot see it."""
    acc = store.account_id(conn, EMAIL)
    if kind == "index_drive_file":
        f = store.upsert_drive_file(conn, acc, "svc-test-race", "svc-test race", mime_type="text/plain")["drive_file_pk"]
        add = lambda c: store.enqueue_drive_file(c, f)
        where, args = "drive_file_id=%s", (f,)
    else:
        column = "folder_id" if kind == "folder_pull" else "file_id"
        add = lambda c: store.enqueue_drive_pull(c, EMAIL, **{column: "svc-test-race"})
        where, args = f"account=%s and {column}='svc-test-race'", (EMAIL,)

    first, second = store.connect(DSN), store.connect(DSN)
    result: list = []

    def run_second():
        try:
            result.append(add(second))
        except Exception as e:  # surfaced by the assert below instead of dying in the thread
            result.append(e)

    try:
        t = threading.Thread(target=run_second)
        with first.transaction():
            assert add(first) is True
            t.start()
            t.join(timeout=2)  # with the unique index it is still blocked on `first` here
        t.join(timeout=30)
        assert result == [False]
        assert conn.execute(f"select count(*) n from gws.ingest_jobs where {where}", args).fetchone()["n"] == 1
    finally:
        first.close()
        second.close()


def test_a_finished_job_does_not_block_the_next_enqueue(conn):
    """Only queued/running rows are unique: after done or error the same pull and index can be queued again."""
    acc = store.account_id(conn, EMAIL)
    f = store.upsert_drive_file(conn, acc, "svc-test-again", "svc-test again", mime_type="text/plain")["drive_file_pk"]
    for status in ("done", "error"):
        assert store.enqueue_drive_pull(conn, EMAIL, file_id="svc-test-again") is True
        assert store.enqueue_drive_pull(conn, EMAIL, folder_id="svc-test-again") is True
        assert store.enqueue_drive_file(conn, f) is True
        conn.execute("update gws.ingest_jobs set status=%s::gws.job_status where account=%s or drive_file_id=%s", (status, EMAIL, f))


def test_new_content_resets_indexed_and_same_content_keeps_it(conn):
    acc = store.account_id(conn, EMAIL)

    def put(body, **kw):
        return store.upsert_drive_file(conn, acc, "svc-test-reindex", body, mime_type="text/plain", **kw)["drive_file_pk"]

    def indexed(pk):
        return conn.execute("select indexed from gws.drive_files where id=%s", (pk,)).fetchone()["indexed"]

    pk = put("svc-test v1")
    assert indexed(pk) is False
    conn.execute("update gws.drive_files set indexed=true where id=%s", (pk,))
    put("svc-test v1", name="renamed only")
    assert indexed(pk) is True
    put("svc-test v2")
    assert indexed(pk) is False


@pytest.mark.parametrize("action", ["complete", "fail", "finish_ok", "finish_error"])
def test_a_stale_worker_cannot_overwrite_a_reclaimed_job(conn, action):
    acc = store.account_id(conn, EMAIL)
    f = store.upsert_drive_file(conn, acc, "svc-test-lease", "svc-test lease")["drive_file_pk"]
    store.enqueue_drive_pull(conn, EMAIL, file_id="svc-test-lease")
    jid = conn.execute("select id from gws.ingest_jobs where account=%s and file_id='svc-test-lease'", (EMAIL,)).fetchone()["id"]

    def claim_as(worker):
        assert jid in [j["id"] for j in store.claim_drive_pulls(conn, worker, limit=100)]

    def act(worker):
        if action == "complete":
            return store.complete_drive_pull(conn, jid, drive_file_id=f, worker_id=worker)
        if action == "fail":
            return store.fail_drive_pull(conn, jid, "boom", attempts=4, worker_id=worker)
        return store.finish(conn, jid, None if action == "finish_ok" else "boom", attempts=4, worker_id=worker)

    claim_as("svc-stale")
    conn.execute("update gws.ingest_jobs set locked_at = now() - interval '1 hour' where id=%s", (jid,))
    claim_as("svc-fresh")

    before = _status(conn, jid)
    assert act("svc-stale") is False
    assert _status(conn, jid) == before and before["lb"] == "svc-fresh"

    assert act("svc-fresh") is True
    after = _status(conn, jid)
    assert after["s"] == ("done" if action in ("complete", "finish_ok") else "error") and after["lb"] is None
    # no longer running: a late call changes nothing, with or without a worker id
    assert act("svc-fresh") is False
    assert act(None) is False
    assert _status(conn, jid) == after
