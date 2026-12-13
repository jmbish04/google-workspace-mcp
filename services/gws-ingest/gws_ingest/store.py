"""Postgres access for the ingest service. Plain SQL against schema `gws`."""
from __future__ import annotations

from typing import Any

import psycopg
from psycopg.rows import dict_row

from .rules import MailFacts


def connect(dsn: str) -> psycopg.Connection:
    return psycopg.connect(dsn, row_factory=dict_row, autocommit=True)


def load_rules(conn: psycopg.Connection) -> list[dict[str, Any]]:
    return conn.execute(
        "select id, name, project_id, target::text as target, priority, enabled, conditions, actions "
        "from gws.ingest_rules where enabled order by priority, id"
    ).fetchall()


def account_id(conn: psycopg.Connection, email: str) -> int:
    kind = "consumer" if email.lower().endswith(("@gmail.com", "@googlemail.com")) else "workspace"
    return conn.execute(
        "insert into gws.accounts (email, kind) values (%s, %s::gws.account_kind) "
        "on conflict (email) do update set email = excluded.email returning id",
        (email, kind),
    ).fetchone()["id"]


def get_cursor(conn: psycopg.Connection, acc: int) -> int | None:
    r = conn.execute("select extract(epoch from last_polled_at)::bigint as t from gws.sync_cursors where account_id=%s", (acc,)).fetchone()
    return r["t"] if r and r["t"] else None


def set_cursor(conn: psycopg.Connection, acc: int, status: str = "idle", error: str | None = None, advance: bool = True) -> None:
    conn.execute(
        "insert into gws.sync_cursors (account_id, last_polled_at, status, error) values (%s, now(), %s, %s) "
        "on conflict (account_id) do update set status=excluded.status, error=excluded.error, "
        "last_polled_at = case when %s then now() else gws.sync_cursors.last_polled_at end",
        (acc, status, error, advance),
    )


def thread_messages(conn: psycopg.Connection, acc: int, gmail_thread_id: str) -> list[dict[str, Any]]:
    return conn.execute(
        "select id, gmail_message_id, subject, to_jsonb(label_ids) as labels, headers, body_text "
        "from gws.gmail_messages where account_id=%s and gmail_thread_id=%s and gone_at is null order by internal_date, id",
        (acc, gmail_thread_id),
    ).fetchall()


def facts_of(row: dict[str, Any]) -> MailFacts:
    h = row["headers"] or {}
    return MailFacts(
        sender=str(h.get("from", "")),
        to=" ".join(str(h.get(k, "")) for k in ("to", "cc")),
        subject=str(row["subject"] or h.get("subject", "")),
        body=row["body_text"] or "",
        labels=list(row["labels"] or []),
    )


def enqueue(conn: psycopg.Connection, kind: str, message_id: int | None = None, attachment_id: int | None = None) -> bool:
    """Queue a job unless an identical queued/running one exists. Returns whether one was added."""
    r = conn.execute(
        "insert into gws.ingest_jobs (kind, message_id, attachment_id) "
        "select %s::gws.job_kind, %s, %s where not exists ("
        "  select 1 from gws.ingest_jobs where kind=%s::gws.job_kind and status in ('queued','running') "
        "  and message_id is not distinct from %s and attachment_id is not distinct from %s) returning id",
        (kind, message_id, attachment_id, kind, message_id, attachment_id),
    ).fetchone()
    return r is not None


def enqueue_drive_pull(
    conn: psycopg.Connection, account: str, *, folder_id: str | None = None, file_id: str | None = None,
    maestro_issue_id: int | None = None, maestro_project_key: str = "google-workspace-mcp",
) -> bool:
    """Queue a `drive_pull` for exactly one of folder_id / file_id (bare Drive ids), as `account`.
    Skipped when the same pull is already queued or running. Returns whether one was added."""
    if bool(folder_id) == bool(file_id):
        raise ValueError("drive_pull needs exactly one of folder_id or file_id")
    if not account:
        raise ValueError("drive_pull needs an account")
    # Naming the conflict target makes a missing index an error instead of silently allowing duplicates.
    target = "folder_id" if folder_id else "file_id"
    r = conn.execute(
        "insert into gws.ingest_jobs (kind, account, folder_id, file_id, maestro_issue_id, maestro_project_key) "
        "values ('drive_pull', %s, %s, %s, %s, %s) "
        f"on conflict (account, {target}) where status in ('queued','running') and {target} is not null "
        "do nothing returning id",
        (account, folder_id or None, file_id or None, maestro_issue_id, maestro_project_key),
    ).fetchone()
    return r is not None


def claim_drive_pulls(conn: psycopg.Connection, worker: str, limit: int = 5, stale_minutes: int = 15) -> list[dict[str, Any]]:
    return claim(conn, worker, limit, stale_minutes, kinds=["drive_pull"])


# A job may only be closed while it is `running`, and, when `worker_id` is given, only by the worker that
# holds it: after a stale claim is taken over, the old worker's late result must change nothing.
_LEASED = " where id=%s and status='running' and (%s::text is null or locked_by=%s)"


def complete_drive_pull(
    conn: psycopg.Connection, job_id: int, drive_file_id: int | None = None, worker_id: str | None = None,
) -> bool:
    """Mark a pull done. `drive_file_id` links a single-file pull to the stored gws.drive_files row.
    Pass the claiming `worker_id`. Returns False, changing nothing, if that lease is gone."""
    return conn.execute(
        "update gws.ingest_jobs set status='done', error=null, locked_by=null, "
        "drive_file_id = coalesce(%s, drive_file_id)" + _LEASED + " and kind='drive_pull'",
        (drive_file_id, job_id, worker_id, worker_id),
    ).rowcount == 1


def fail_drive_pull(
    conn: psycopg.Connection, job_id: int, error: str, attempts: int, max_attempts: int = 4,
    worker_id: str | None = None,
) -> bool:
    """Retry with the queue's backoff, or park as `error` once attempts run out. Lease rules as `finish`."""
    return finish(conn, job_id, error, max_attempts=max_attempts, attempts=attempts, worker_id=worker_id)


def upsert_drive_file(
    conn: psycopg.Connection, acc: int, drive_file_id: str, content: bytes | str, *, name: str | None = None,
    mime_type: str | None = None, content_mime_type: str | None = None, parent_drive_id: str | None = None,
    md5: str | None = None, modified_at: str | None = None, extraction_method: str | None = None,
) -> dict[str, Any]:
    """Store one Drive file, content-addressed. `content` is raw bytes, or exported Markdown/text (hashed as UTF-8
    and kept as extracted_text). Identical content is stored once in gws.file_contents (a repeat or a copy
    reuses the row, so nothing is embedded twice). `mime_type` is the file's own Google type, kept on
    gws.drive_files even when `content` is an export; `content_mime_type` describes the stored bytes."""
    import hashlib

    raw = content.encode("utf-8") if isinstance(content, str) else content
    sha = hashlib.sha256(raw).hexdigest()
    text = content if isinstance(content, str) else None
    with conn.transaction():
        made = conn.execute(
            "insert into gws.file_contents (sha256, size_bytes, mime_type, extracted_text, extraction_method) "
            "values (%s, %s, %s, %s, %s::gws.extraction_method) on conflict (sha256) do update set "
            "extracted_text = coalesce(gws.file_contents.extracted_text, excluded.extracted_text), "
            "extraction_method = coalesce(gws.file_contents.extraction_method, excluded.extraction_method) "
            "returning id, (xmax = 0) as inserted",
            (sha, len(raw), content_mime_type or mime_type, text, extraction_method),
        ).fetchone()
        cid = made["id"]
        f = conn.execute(
            "insert into gws.drive_files (account_id, drive_file_id, name, mime_type, parent_drive_id, md5, modified_at, content_id) "
            "values (%s, %s, %s, %s, %s, %s, %s::timestamptz, %s) "
            "on conflict (account_id, drive_file_id) do update set name=coalesce(excluded.name, gws.drive_files.name), "
            "mime_type=coalesce(excluded.mime_type, gws.drive_files.mime_type), "
            "parent_drive_id=coalesce(excluded.parent_drive_id, gws.drive_files.parent_drive_id), "
            "md5=coalesce(excluded.md5, gws.drive_files.md5), modified_at=coalesce(excluded.modified_at, gws.drive_files.modified_at), "
            "content_id=excluded.content_id, "
            "indexed=case when gws.drive_files.content_id is distinct from excluded.content_id then false "
            "else gws.drive_files.indexed end returning id",
            (acc, drive_file_id, name, mime_type, parent_drive_id, md5, modified_at, cid),
        ).fetchone()
    return {"drive_file_pk": f["id"], "content_id": cid, "sha256": sha, "deduped": not made["inserted"]}


def enqueue_drive_file(
    conn: psycopg.Connection, drive_file_pk: int, maestro_issue_id: int | None = None,
    maestro_project_key: str = "google-workspace-mcp",
) -> bool:
    """Queue `index_drive_file` for a stored Drive file unless one is already queued/running."""
    r = conn.execute(
        "insert into gws.ingest_jobs (kind, drive_file_id, maestro_issue_id, maestro_project_key) "
        "values ('index_drive_file', %s, %s, %s) "
        "on conflict (drive_file_id) where status in ('queued','running') and kind = 'index_drive_file' "
        "do nothing returning id",
        (drive_file_pk, maestro_issue_id, maestro_project_key),
    ).fetchone()
    return r is not None


def purge_completed_jobs(conn: psycopg.Connection, retention_days: int = 30) -> int:
    """Delete `done` jobs older than the retention window (queued, running and error rows are never touched).
    Age is measured from when the job was last claimed, falling back to creation. Returns rows deleted."""
    if retention_days < 1:
        raise ValueError("retention_days must be at least 1")
    return conn.execute(
        "delete from gws.ingest_jobs where status='done' and coalesce(locked_at, created_at) < now() - make_interval(days => %s)",
        (retention_days,),
    ).rowcount


def record_hit(conn: psycopg.Connection, rule_id: int, message_id: int) -> None:
    conn.execute(
        "insert into gws.ingest_rule_hits (rule_id, message_id) select %s, %s "
        "where not exists (select 1 from gws.ingest_rule_hits where rule_id=%s and message_id=%s)",
        (rule_id, message_id, rule_id, message_id),
    )


def claim(
    conn: psycopg.Connection, worker: str, limit: int = 5, stale_minutes: int = 15,
    kinds: list[str] | tuple[str, ...] | None = None,
) -> list[dict[str, Any]]:
    """Take queued jobs (and ones a dead worker left running) with FOR UPDATE SKIP LOCKED.
    `kinds` limits the claim to those job kinds; None takes any. A worker loop must pass the kinds it
    has handlers for, or it claims (and burns the attempts of) jobs nothing can run yet."""
    if kinds is not None:
        kinds = list(kinds)  # psycopg adapts a list, not a tuple, to text[]
        if not kinds:
            return []
    return conn.execute(
        "update gws.ingest_jobs j set status='running', locked_by=%s, locked_at=now(), attempts=attempts+1 "
        "where j.id in (select id from gws.ingest_jobs where "
        "  ((status='queued' and run_after <= now()) or (status='running' and locked_at < now() - make_interval(mins => %s))) "
        "  and (%s::text[] is null or kind::text = any(%s::text[])) "
        "  order by run_after, id limit %s for update skip locked) "
        "returning j.id, j.kind::text as kind, j.message_id, j.attachment_id, j.drive_file_id, "
        "j.account, j.folder_id, j.file_id, j.maestro_project_key, j.maestro_issue_id, j.attempts",
        (worker, stale_minutes, kinds, kinds, limit),
    ).fetchall()


def finish(
    conn: psycopg.Connection, job_id: int, error: str | None, max_attempts: int = 4, attempts: int = 1,
    worker_id: str | None = None,
) -> bool:
    """Close or requeue a running job. Pass the claiming `worker_id`. Returns False, changing nothing,
    if the job is no longer running under that lease."""
    lease = (job_id, worker_id, worker_id)
    if error is None:
        cur = conn.execute("update gws.ingest_jobs set status='done', error=null, locked_by=null" + _LEASED, lease)
    elif attempts >= max_attempts:
        cur = conn.execute("update gws.ingest_jobs set status='error', error=%s, locked_by=null" + _LEASED, (error[:1000], *lease))
    else:  # retry with backoff 1, 4, 9 minutes
        cur = conn.execute(
            "update gws.ingest_jobs set status='queued', error=%s, locked_by=null, run_after=now() + make_interval(mins => %s)" + _LEASED,
            (error[:1000], attempts * attempts, *lease),
        )
    return cur.rowcount == 1


def replace_message_chunks(conn: psycopg.Connection, message_pk: int, chunks: list[str], vecs: list[str], model: str) -> None:
    with conn.transaction():
        conn.execute("delete from gws.content_chunks where message_id=%s", (message_pk,))
        for i, (t, v) in enumerate(zip(chunks, vecs)):
            conn.execute(
                "insert into gws.content_chunks (message_id, chunk_index, text, embedding, model) values (%s,%s,%s,%s::vector,%s)",
                (message_pk, i, t, v, model),
            )


def replace_content_chunks(conn: psycopg.Connection, content_pk: int, chunks: list[str], vecs: list[str], model: str) -> None:
    with conn.transaction():
        conn.execute("delete from gws.content_chunks where content_id=%s", (content_pk,))
        for i, (t, v) in enumerate(zip(chunks, vecs)):
            conn.execute(
                "insert into gws.content_chunks (content_id, chunk_index, text, embedding, model) values (%s,%s,%s,%s::vector,%s)",
                (content_pk, i, t, v, model),
            )


def search(conn: psycopg.Connection, vec: str, query: str, limit: int = 10, project_key: str | None = None) -> list[dict[str, Any]]:
    """Hybrid: reciprocal-rank fusion of cosine similarity and full-text rank, over message and document chunks."""
    return conn.execute(
        """
        with sem as (
          select id, row_number() over (order by embedding <=> %(v)s::vector) as r
          from gws.content_chunks where embedding is not null order by embedding <=> %(v)s::vector limit 50),
        fts as (
          select id, row_number() over (order by ts_rank(tsv, plainto_tsquery('english', %(q)s)) desc) as r
          from gws.content_chunks where tsv @@ plainto_tsquery('english', %(q)s) order by 2 limit 50),
        fused as (
          select coalesce(sem.id, fts.id) as id,
                 coalesce(1.0/(60+sem.r),0) + coalesce(1.0/(60+fts.r),0) as score
          from sem full join fts on sem.id = fts.id)
        select c.id as chunk_id, f.score, c.text,
               m.gmail_message_id, m.gmail_thread_id, m.subject,
               fc.sha256, (select a.filename from gws.gmail_attachments a where a.content_id = fc.id order by a.id limit 1) as filename
        from fused f
        join gws.content_chunks c on c.id = f.id
        left join gws.gmail_messages m on m.id = c.message_id
        left join gws.file_contents fc on fc.id = c.content_id
        where (%(p)s::text is null or exists (
          select 1 from app.project_threads pt join app.projects pr on pr.id = pt.project_id
          join gws.gmail_threads t on t.id = pt.thread_id
          where pr.key = %(p)s and (t.id = m.thread_id or t.id in (
            select m2.thread_id from gws.gmail_attachments a2 join gws.gmail_messages m2 on m2.id = a2.message_id where a2.content_id = c.content_id))))
        order by f.score desc limit %(l)s
        """,
        {"v": vec, "q": query, "l": limit, "p": project_key},
    ).fetchall()
