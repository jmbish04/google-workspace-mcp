"""Job handlers: embed a message body, extract an attachment, embed extracted document text."""
from __future__ import annotations

from typing import Any, Callable
import logging

import psycopg

from . import store
from .chunking import chunk_text
from .config import Settings
from .guardian import embed, vec_literal
from .worker_client import MAX_FOLDER_DEPTH, PayloadTooLargeError, WorkerClient

log = logging.getLogger("gws_ingest.jobs")


def _message(conn: psycopg.Connection, pk: int) -> dict[str, Any] | None:
    return conn.execute(
        "select m.id, m.gmail_message_id, m.subject, m.body_text, a.email::text as account "
        "from gws.gmail_messages m join gws.accounts a on a.id = m.account_id where m.id=%s",
        (pk,),
    ).fetchone()


def embed_message(conn: psycopg.Connection, s: Settings, job: dict[str, Any], **_: Any) -> None:
    m = _message(conn, job["message_id"])
    if not m:
        return
    text = f"{m['subject'] or ''}\n\n{m['body_text'] or ''}".strip()
    chunks = chunk_text(text)
    vecs = [vec_literal(v) for v in embed(s, chunks)] if chunks else []
    store.replace_message_chunks(conn, m["id"], chunks, vecs, s.embed_model)


def extract_attachment(conn: psycopg.Connection, s: Settings, job: dict[str, Any], worker: WorkerClient | None = None, **_: Any) -> None:
    """Have the Worker stage the message's attachments to Drive and extract text (OCR, Office -> Markdown).
    The Worker writes file_contents/gmail_attachments; this then queues embedding of any new text."""
    a = conn.execute(
        "select a.id, a.is_junk, m.gmail_message_id, acc.email::text as account "
        "from gws.gmail_attachments a join gws.gmail_messages m on m.id=a.message_id "
        "join gws.accounts acc on acc.id=m.account_id where a.id=%s",
        (job["attachment_id"],),
    ).fetchone()
    if not a or a["is_junk"]:
        return
    w = worker or WorkerClient(s)
    w.tool("gmail_get_message", {"id": a["gmail_message_id"], "includeAttachmentText": True, "as_user": a["account"]})
    row = conn.execute("select content_id from gws.gmail_attachments where id=%s", (a["id"],)).fetchone()
    if row and row["content_id"]:
        conn.execute(
            "insert into gws.ingest_jobs (kind, attachment_id) select 'embed_content', %s where not exists "
            "(select 1 from gws.ingest_jobs where kind='embed_content' and attachment_id=%s and status in ('queued','running'))",
            (a["id"], a["id"]),
        )


def _embed_content_if_needed(conn: psycopg.Connection, s: Settings, content_id: int, extracted_text: str | None) -> None:
    """Chunk and embed extracted text for `content_id` unless already embedded under `s.embed_model`."""
    have = conn.execute("select 1 from gws.content_chunks where content_id=%s and model=%s limit 1", (content_id, s.embed_model)).fetchone()
    if have:
        return
    chunks = chunk_text(extracted_text or "")
    vecs = [vec_literal(v) for v in embed(s, chunks)] if chunks else []
    store.replace_content_chunks(conn, content_id, chunks, vecs, s.embed_model)


def embed_content(conn: psycopg.Connection, s: Settings, job: dict[str, Any], **_: Any) -> None:
    r = conn.execute(
        "select fc.id, fc.extracted_text from gws.gmail_attachments a join gws.file_contents fc on fc.id=a.content_id where a.id=%s",
        (job["attachment_id"],),
    ).fetchone()
    if not r:
        return
    # Dedupe: identical bytes already embedded under this model -> reuse, never re-embed.
    _embed_content_if_needed(conn, s, r["id"], r["extracted_text"])
    conn.execute("update gws.gmail_attachments set status='embedded' where id=%s", (job["attachment_id"],))


def _pull_and_enqueue_file(
    conn: psycopg.Connection, w: WorkerClient, file_id: str, account: str | None,
    *, parent_drive_id: str | None = None, maestro_issue_id: int | None = None,
    maestro_project_key: str = "google-workspace-mcp",
) -> int:
    res = w.pull_file(file_id, account=account)
    resolved_account = res.get("account") or account
    if not resolved_account:
        raise RuntimeError(f"cannot store drive_file {file_id}: no account resolved")
    acc_id = store.account_id(conn, resolved_account)
    payload = res["text"] if res["text"] is not None else res["content"]
    up = store.upsert_drive_file(
        conn,
        acc_id,
        res["file_id"],
        payload,
        name=res.get("name"),
        mime_type=res.get("source_mime_type"),
        content_mime_type=res.get("delivered_mime_type"),
        parent_drive_id=parent_drive_id,
        md5=res.get("md5"),
        modified_at=res.get("modified_time"),
        extraction_method="plain" if res["text"] is not None else None,
    )
    store.enqueue_drive_file(
        conn,
        up["drive_file_pk"],
        maestro_issue_id=maestro_issue_id,
        maestro_project_key=maestro_project_key,
    )
    return up["drive_file_pk"]


def drive_pull(conn: psycopg.Connection, s: Settings, job: dict[str, Any], worker: WorkerClient | None = None, **_: Any) -> None:
    """Pull a Drive file or folder via the Worker, persist to gws.drive_files, and queue index_drive_file."""
    w = worker or WorkerClient(s)
    account = job.get("account")
    issue_id = job.get("maestro_issue_id")
    project_key = job.get("maestro_project_key") or "google-workspace-mcp"
    if job.get("folder_id"):
        listing = w.list_folder_files(job["folder_id"], account=account, max_depth=MAX_FOLDER_DEPTH)
        resolved_acc = listing.get("account") or account
        for entry in listing.get("files", []):
            if entry.get("isFolder"):
                continue
            parents = entry.get("parents") or []
            try:
                _pull_and_enqueue_file(
                    conn, w, entry["id"], resolved_acc,
                    parent_drive_id=parents[0] if parents else job["folder_id"],
                    maestro_issue_id=issue_id, maestro_project_key=project_key,
                )
            except PayloadTooLargeError as e:
                log.warning("skipping oversize file %s in folder %s: %s", entry.get("id"), job["folder_id"], e)
    elif job.get("file_id"):
        pk = _pull_and_enqueue_file(
            conn, w, job["file_id"], account,
            maestro_issue_id=issue_id, maestro_project_key=project_key,
        )
        conn.execute("update gws.ingest_jobs set drive_file_id=%s where id=%s", (pk, job["id"]))


def index_drive_file(conn: psycopg.Connection, s: Settings, job: dict[str, Any], **_: Any) -> dict[str, Any] | None:
    """Chunk and embed extracted text for a stored gws.drive_files row, then mark indexed=true."""
    r = conn.execute(
        "select df.id, fc.id as content_id, fc.extracted_text "
        "from gws.drive_files df join gws.file_contents fc on fc.id = df.content_id where df.id = %s",
        (job["drive_file_id"],),
    ).fetchone()
    if not r:
        return None
    if not r["extracted_text"]:
        return {"status": "stored_without_text", "indexed": False}
    _embed_content_if_needed(conn, s, r["content_id"], r["extracted_text"])
    conn.execute("update gws.drive_files set indexed=true where id=%s", (job["drive_file_id"],))
    return {"status": "indexed", "indexed": True}


HANDLERS: dict[str, Callable[..., None]] = {
    "embed_message": embed_message,
    "extract_attachment": extract_attachment,
    "embed_content": embed_content,
    "drive_pull": drive_pull,
    "index_drive_file": index_drive_file,
}


def run_job(conn: psycopg.Connection, s: Settings, job: dict[str, Any], worker: WorkerClient | None = None) -> None:
    h = HANDLERS.get(job["kind"])
    if h is None:
        raise RuntimeError(f"no handler for job kind {job['kind']}")
    h(conn, s, job, worker=worker)
