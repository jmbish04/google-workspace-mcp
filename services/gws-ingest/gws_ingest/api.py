"""HTTP surface: /health, /api/health, /search, /rules, and authenticated /drive/* routes."""
from __future__ import annotations

import base64
import hmac
import html
import json
from typing import Any, Callable

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Response
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel, Field

from . import store
from .config import Settings
from .guardian import embed, vec_literal
from .worker_client import MAX_DRIVE_BYTES, PayloadTooLargeError, WorkerClient, WorkerError


class RuleIn(BaseModel):
    name: str
    target: str = Field(pattern="^(gmail|drive)$")
    priority: int = 100
    enabled: bool = True
    project_key: str | None = None
    conditions: dict[str, Any] = {}
    actions: dict[str, Any] = {}


class SearchIn(BaseModel):
    query: str
    limit: int = Field(10, ge=1, le=50)
    project_key: str | None = None


class DriveFolderListIn(BaseModel):
    folder: str
    account: str | None = None
    max_depth: int = Field(5, ge=1, le=5)
    max_nodes: int = Field(2000, ge=1, le=5000)
    include_folders: bool = False
    mime_types: list[str] | None = None


class DriveFilePullIn(BaseModel):
    file: str
    account: str | None = None
    export_mime_type: str = "text/markdown"
    include_doc_ast: bool = False


def _parse_accept_q(part: str) -> tuple[str, float]:
    segments = [p.strip().lower() for p in part.split(";")]
    media = segments[0]
    q = 1.0
    for seg in segments[1:]:
        if seg.startswith("q="):
            try:
                q = max(0.0, min(1.0, float(seg[2:])))
            except ValueError:
                q = 0.0
    return media, q


def _wants_html(accept: str) -> bool:
    if not accept:
        return False
    q_html: float | None = None
    q_json: float | None = None
    first_html = first_json = len(accept) + 1
    idx = 0
    for raw_part in accept.split(","):
        media, q = _parse_accept_q(raw_part)
        if media == "text/html" and q_html is None:
            q_html = q
            first_html = idx
        elif media == "application/json" and q_json is None:
            q_json = q
            first_json = idx
        idx += 1
    if q_html is None or q_html <= 0.0:
        return False
    if q_json is None or q_json <= 0.0:
        return True
    if q_html != q_json:
        return q_html > q_json
    return first_html < first_json


def _render_health_html(ok: bool, checks: dict[str, dict[str, Any]]) -> str:
    status_label = "OK" if ok else "FAIL"
    badge_bg = "#14532d" if ok else "#7f1d1d"
    badge_fg = "#86efac" if ok else "#fca5a5"
    rows = []
    for name, detail in checks.items():
        c_ok = bool(detail.get("ok"))
        pill_bg = "#14532d" if c_ok else "#7f1d1d"
        pill_fg = "#86efac" if c_ok else "#fca5a5"
        pill_txt = "PASS" if c_ok else "FAIL"
        meta = {k: v for k, v in detail.items() if k != "ok"}
        rows.append(
            f"<tr>"
            f"<td><code>{html.escape(name)}</code></td>"
            f"<td><span class='pill' style='background:{pill_bg};color:{pill_fg}'>{pill_txt}</span></td>"
            f"<td><pre>{html.escape(json.dumps(meta, indent=2, default=str))}</pre></td>"
            f"</tr>"
        )
    return f"""<!doctype html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>gws-ingest health — {status_label}</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{ margin: 0; padding: 2rem; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #09090b; color: #fafafa; }}
  .wrap {{ max-width: 880px; margin: 0 auto; }}
  .hdr {{ display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #27272a; padding-bottom: 1rem; margin-bottom: 1.5rem; }}
  .pill {{ display: inline-block; padding: 0.2rem 0.6rem; border-radius: 9999px; font-size: 0.75rem; font-weight: 600; letter-spacing: 0.04em; }}
  table {{ width: 100%; border-collapse: collapse; background: #18181b; border: 1px solid #27272a; border-radius: 0.5rem; overflow: hidden; }}
  th, td {{ text-align: left; padding: 0.75rem 1rem; border-bottom: 1px solid #27272a; vertical-align: top; }}
  th {{ font-size: 0.75rem; text-transform: uppercase; color: #a1a1aa; background: #09090b; }}
  pre {{ margin: 0; font-size: 0.8rem; color: #d4d4d8; white-space: pre-wrap; word-break: break-word; }}
  code {{ font-size: 0.85rem; color: #e4e4e7; }}
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <h1 style="margin:0;font-size:1.25rem;">gws-ingest status</h1>
    <span class="pill" style="background:{badge_bg};color:{badge_fg}">{status_label}</span>
  </div>
  <table>
    <thead><tr><th>Check</th><th>Status</th><th>Details</th></tr></thead>
    <tbody>{"".join(rows)}</tbody>
  </table>
</div>
</body>
</html>"""


def _run_health_checks(s: Settings, worker: WorkerClient) -> tuple[bool, dict[str, dict[str, Any]]]:
    checks: dict[str, dict[str, Any]] = {}
    try:
        c = store.connect(s.pg_dsn)
        try:
            r = c.execute(
                "select (select count(*) from gws.gmail_messages) as messages, "
                "(select count(*) from gws.content_chunks) as chunks, "
                "(select count(*) from gws.drive_files) as drive_files, "
                "(select count(*) from gws.file_contents) as file_contents, "
                "(select count(*) from gws.ingest_jobs) as ingest_jobs, "
                "(select count(*) from gws.ingest_jobs where status in ('queued','running')) as backlog, "
                "(select count(*) from gws.ingest_jobs where status='error') as errored"
            ).fetchone()
        finally:
            c.close()
        checks["postgres"] = {"ok": True, **r}
    except Exception as e:
        checks["postgres"] = {"ok": False, "error": str(e)[:200]}

    try:
        v = embed(s, ["health"])
        checks["guardian_embeddings"] = {"ok": len(v[0]) == s.embed_dims, "model": s.embed_model, "dims": len(v[0])}
    except Exception as e:
        checks["guardian_embeddings"] = {"ok": False, "error": str(e)[:200]}

    try:
        r2 = httpx.get(f"{s.worker_url}/health", timeout=20)
        checks["worker"] = {"ok": r2.status_code == 200, "status": r2.status_code}
    except Exception as e:
        checks["worker"] = {"ok": False, "error": str(e)[:200]}

    try:
        dg = worker.check_drive_gateway()
        checks["drive_gateway"] = {"ok": True, **dg}
    except Exception as e:
        checks["drive_gateway"] = {"ok": False, "error": str(e)[:200]}

    ok = all(c["ok"] for c in checks.values())
    return ok, checks


def _serialize_pulled_file(res: dict[str, Any]) -> dict[str, Any]:
    raw: bytes = res.get("content") or b""
    out = {k: v for k, v in res.items() if k != "content"}
    out["content_base64"] = base64.b64encode(raw).decode("ascii")
    return out


def build_app(s: Settings, worker_factory: Callable[[Settings], WorkerClient] | None = None) -> FastAPI:
    app = FastAPI(title="gws-ingest")

    def _worker() -> WorkerClient:
        return (worker_factory or WorkerClient)(s)

    def auth(authorization: str = Header("")) -> None:
        tok = authorization.removeprefix("Bearer ").strip()
        if not tok or not hmac.compare_digest(tok, s.api_key):
            raise HTTPException(401, "unauthorized")

    def _list_folder(
        folder: str, *, account: str | None, max_depth: int, max_nodes: int,
        include_folders: bool, mime_types: list[str] | None,
    ) -> dict[str, Any]:
        try:
            return _worker().list_folder_files(
                folder,
                account=account,
                max_nodes=max_nodes,
                max_depth=max_depth,
                include_folders=include_folders,
                mime_types=mime_types,
            )
        except ValueError as e:
            raise HTTPException(422, str(e)) from e
        except WorkerError as e:
            raise HTTPException(502, str(e)) from e

    def _pull_file(
        file: str, *, account: str | None, export_mime_type: str, include_doc_ast: bool,
    ) -> dict[str, Any]:
        try:
            res = _worker().pull_file(
                file,
                export_mime_type=export_mime_type,
                include_doc_ast=include_doc_ast,
                account=account,
            )
        except ValueError as e:
            raise HTTPException(422, str(e)) from e
        except PayloadTooLargeError as e:
            raise HTTPException(413, str(e)) from e
        except WorkerError as e:
            raise HTTPException(502, str(e)) from e
        if res.get("size", 0) > MAX_DRIVE_BYTES:
            raise HTTPException(413, f"file size {res['size']} exceeds 15 MB ceiling ({MAX_DRIVE_BYTES} bytes)")
        return res

    @app.get("/api/health")
    def api_health() -> JSONResponse:
        """Canonical JSON health check across Postgres, Guardian embeddings, Worker, and Drive gateway."""
        ok, checks = _run_health_checks(s, _worker())
        return JSONResponse({"status": "ok" if ok else "fail", "checks": checks}, status_code=200 if ok else 503)

    @app.get("/health")
    def health(accept: str = Header("")) -> Response:
        """Content-negotiated health check: dark HTML status dashboard for text/html, JSON otherwise."""
        ok, checks = _run_health_checks(s, _worker())
        code = 200 if ok else 503
        if _wants_html(accept):
            return HTMLResponse(_render_health_html(ok, checks), status_code=code, headers={"Vary": "Accept"})
        return JSONResponse({"status": "ok" if ok else "fail", "checks": checks}, status_code=code, headers={"Vary": "Accept"})

    @app.post("/drive/folders/list", dependencies=[Depends(auth)])
    def drive_folders_list(body: DriveFolderListIn) -> dict[str, Any]:
        return _list_folder(
            body.folder,
            account=body.account,
            max_depth=body.max_depth,
            max_nodes=body.max_nodes,
            include_folders=body.include_folders,
            mime_types=body.mime_types,
        )

    @app.get("/drive/folders/{folder_id}/files", dependencies=[Depends(auth)])
    def drive_folder_files(
        folder_id: str,
        account: str | None = None,
        max_depth: int = Query(5, ge=1, le=5),
        max_nodes: int = Query(2000, ge=1, le=5000),
        include_folders: bool = False,
        mime_types: list[str] | None = Query(None),
    ) -> dict[str, Any]:
        return _list_folder(
            folder_id,
            account=account,
            max_depth=max_depth,
            max_nodes=max_nodes,
            include_folders=include_folders,
            mime_types=mime_types,
        )

    @app.post("/drive/files/pull", dependencies=[Depends(auth)])
    def drive_files_pull(body: DriveFilePullIn) -> dict[str, Any]:
        res = _pull_file(
            body.file,
            account=body.account,
            export_mime_type=body.export_mime_type,
            include_doc_ast=body.include_doc_ast,
        )
        return _serialize_pulled_file(res)

    @app.get("/drive/files/{file_id}/content", dependencies=[Depends(auth)])
    def drive_file_content(
        file_id: str,
        account: str | None = None,
        export_mime_type: str = "text/markdown",
        include_doc_ast: bool = False,
        raw: bool = False,
    ) -> Any:
        res = _pull_file(
            file_id,
            account=account,
            export_mime_type=export_mime_type,
            include_doc_ast=include_doc_ast,
        )
        if raw:
            return Response(content=res.get("content") or b"", media_type=res.get("delivered_mime_type") or "application/octet-stream")
        return _serialize_pulled_file(res)

    @app.get("/drive/docs/{doc_id}/ast", dependencies=[Depends(auth)])
    def drive_doc_ast(doc_id: str, account: str | None = None) -> dict[str, Any]:
        try:
            return _worker().get_doc_ast(doc_id, account=account)
        except ValueError as e:
            raise HTTPException(422, str(e)) from e
        except WorkerError as e:
            raise HTTPException(502, str(e)) from e

    @app.post("/search", dependencies=[Depends(auth)])
    def search(body: SearchIn) -> dict[str, Any]:
        vec = vec_literal(embed(s, [body.query])[0])
        c = store.connect(s.pg_dsn)
        try:
            return {"results": store.search(c, vec, body.query, body.limit, body.project_key)}
        finally:
            c.close()

    @app.get("/rules", dependencies=[Depends(auth)])
    def list_rules() -> dict[str, Any]:
        c = store.connect(s.pg_dsn)
        try:
            return {"rules": c.execute("select * from gws.ingest_rules order by priority, id").fetchall()}
        finally:
            c.close()

    @app.post("/rules", dependencies=[Depends(auth)])
    def upsert_rule(r: RuleIn) -> dict[str, Any]:
        c = store.connect(s.pg_dsn)
        try:
            pid = None
            if r.project_key:
                row = c.execute("select id from app.projects where key=%s", (r.project_key,)).fetchone()
                if not row:
                    raise HTTPException(422, f"unknown project_key {r.project_key}")
                pid = row["id"]
            return c.execute(
                "insert into gws.ingest_rules (name, project_id, target, priority, enabled, conditions, actions) "
                "values (%s,%s,%s::gws.rule_target,%s,%s,%s::jsonb,%s::jsonb) returning *",
                (r.name, pid, r.target, r.priority, r.enabled, json.dumps(r.conditions), json.dumps(r.actions)),
            ).fetchone()
        finally:
            c.close()

    return app
