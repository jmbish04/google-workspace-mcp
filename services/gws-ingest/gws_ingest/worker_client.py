"""The Worker as Gmail gateway. The Worker holds the working Google grants, so the service
reads Gmail by calling its MCP `code_mode_run` with WORKER_API_KEY (callback over HTTPS).
Reading a thread this way also stores it in Postgres (the Worker's cache writes gws.*)."""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
from typing import Any, Callable

import httpx

from .config import Settings
from .drive import extract_drive_id


class WorkerError(RuntimeError):
    pass


class PayloadTooLargeError(WorkerError):
    """The Worker refused a download over its size cap. Retrying, or another account, cannot help."""


GOOGLE_APPS = "application/vnd.google-apps."
GOOGLE_DOC = GOOGLE_APPS + "document"
FOLDER_MIME = GOOGLE_APPS + "folder"
MAX_DRIVE_BYTES = 15 * 1024 * 1024  # 15 MB ceiling for Drive downloads/exports
MAX_FOLDER_DEPTH = 5
_MAX_DRIVE_B64_LEN = ((MAX_DRIVE_BYTES + 2) // 3) * 4
# Google-native files have no bytes; ask for a text export the index can use. Anything else keeps the Worker's default (PDF).
EXPORT_AS = {
    GOOGLE_APPS + "document": "text/markdown",
    GOOGLE_APPS + "spreadsheet": "text/csv",
    GOOGLE_APPS + "presentation": "text/plain",
}


class WorkerClient:
    def __init__(self, settings: Settings, client: httpx.Client | None = None):
        self.s = settings
        self.c = client or httpx.Client(timeout=300)
        self._id = 0

    def tool(self, name: str, args: dict) -> dict:
        self._id += 1
        code = f"return await tools.{name}({json.dumps(args)});"
        r = self.c.post(
            f"{self.s.worker_url}/mcp",
            headers={"Authorization": f"Bearer {self.s.worker_api_key}", "accept": "application/json, text/event-stream"},
            json={"jsonrpc": "2.0", "id": self._id, "method": "tools/call", "params": {"name": "code_mode_run", "arguments": {"code": code}}},
        )
        if r.status_code != 200:
            raise WorkerError(f"worker {r.status_code}: {r.text[:300]}")
        body = r.json()
        if "error" in body:
            raise WorkerError(str(body["error"])[:300])
        res = body["result"]
        payload = res.get("structuredContent") or json.loads(res["content"][0]["text"])
        if res.get("isError") or payload.get("ok") is False:
            raise WorkerError(str(payload.get("error") or payload)[:300])
        return payload.get("result", payload)

    def list_recent_thread_ids(self, after_epoch: int, account: str | None = None, limit: int = 100) -> list[str]:
        args: dict = {"query": f"after:{after_epoch}", "maxResults": limit}
        if account:
            args["as_user"] = account
        res = self.tool("gmail_list", args)
        seen: list[str] = []
        for m in res.get("messages", []):
            t = m.get("threadId")
            if t and t not in seen:
                seen.append(t)
        return seen

    def index_thread(self, thread_id: str, account: str | None = None, attachments: bool = False) -> dict:
        args: dict = {"threadId": thread_id, "includeAttachments": attachments}
        if account:
            args["as_user"] = account
        return self.tool("gmail_get_thread", args)

    # ---- Drive / Docs ----------------------------------------------------------------------
    # The Worker's default identity is the Workspace account, so every call names its account
    # (`as_user`). With no account given, each of GWS_ACCOUNTS is tried in order and the first
    # that can see the file wins: both of Justin's accounts hold every file, so merging would duplicate.

    def _accounts(self, account: str | None) -> list[str | None]:
        if account:
            return [account]
        return list(self.s.accounts) or [None]

    def _first_account(self, account: str | None, fn: Callable[[str | None], Any]) -> tuple[str | None, Any]:
        last: WorkerError | None = None
        for acc in self._accounts(account):
            try:
                return acc, fn(acc)
            except PayloadTooLargeError:
                raise  # the same file is the same size under every account
            except WorkerError as e:
                last = e
        assert last is not None
        raise last

    @staticmethod
    def _args(args: dict, acc: str | None) -> dict:
        return {**args, "as_user": acc} if acc else args

    def list_folder_files(
        self, folder: str, account: str | None = None, *, max_nodes: int = 2000,
        max_depth: int | None = None, include_folders: bool = False,
        mime_types: list[str] | tuple[str, ...] | None = None,
    ) -> dict:
        """Every file under a Drive folder (id or URL), recursively, as one account.

        Drive's files.list answers 200 with `{"files": []}` for a folder the caller cannot see, so an
        empty listing is not proof of an empty folder. Each account first proves it can see the folder
        (`get_file_metadata`, a 404 for an invisible folder); then `drive_folder_tree` walks it, following
        every nextPageToken and every subfolder on the Worker. A listing that comes back empty on any
        account but the last tries the next account; only the last account's empty answer is believed.

        Returns {"account", "folder_id", "truncated", "files": [{id, name, mimeType, md5Checksum, size,
        modifiedTime, parents, path, isFolder}]}. Folders are dropped unless `include_folders`; `mime_types`
        keeps only those types (folders still follow `include_folders`)."""
        if max_nodes < 1:
            raise ValueError("max_nodes must be at least 1")
        if max_depth is not None and not (1 <= max_depth <= MAX_FOLDER_DEPTH):
            raise ValueError(f"max_depth must be between 1 and {MAX_FOLDER_DEPTH}")
        folder_id = extract_drive_id(folder)
        wanted = set(mime_types) if mime_types else None
        accounts = self._accounts(account)
        last_err: WorkerError | None = None
        first_empty: dict | None = None
        for i, acc in enumerate(accounts):
            final = i == len(accounts) - 1
            try:
                meta = self.tool("get_file_metadata", self._args({"fileId": folder_id}, acc))
                if meta.get("mimeType") and meta["mimeType"] != FOLDER_MIME:
                    raise ValueError(f"{folder_id} is not a folder ({meta['mimeType']})")
                tree = self.tool("drive_folder_tree", self._args({"folderId": folder_id, "maxNodes": max_nodes}, acc))
            except WorkerError as e:
                last_err = e
                continue
            files = []
            for e in tree.get("entries", []):
                if e.get("trashed"):
                    continue
                rel_path = (e.get("path") or "").strip("/")
                if max_depth is not None and rel_path and rel_path.count("/") >= max_depth:
                    continue
                is_folder = bool(e.get("isFolder")) or e.get("mimeType") == FOLDER_MIME
                if is_folder and not include_folders:
                    continue
                if wanted is not None and not is_folder and e.get("mimeType") not in wanted:
                    continue
                files.append({
                    "id": e.get("id"), "name": e.get("name"), "mimeType": e.get("mimeType"),
                    "md5Checksum": e.get("hash"), "size": e.get("size"), "modifiedTime": e.get("modifiedTime"),
                    "parents": e.get("parents") or [], "path": e.get("path"), "isFolder": is_folder,
                })
            out = {"account": acc, "folder_id": folder_id, "truncated": bool(tree.get("truncated")), "files": files}
            # An empty walk (nothing at all came back, before our own filters) may be an account that sees the
            # folder but none of its children: try the next account, keep this answer only as a last resort.
            if not tree.get("entries") and not final:
                first_empty = first_empty or out
                continue
            return out
        if first_empty is not None:
            return first_empty
        assert last_err is not None
        raise last_err

    def pull_file(
        self, file: str, *, export_mime_type: str = "text/markdown", include_doc_ast: bool = False,
        account: str | None = None,
    ) -> dict:
        """Download one file's content. Reads metadata first because `drive_download_base64` reports the
        EXPORT mime type (and an export filename) for Google-native files. Google Docs export as
        `export_mime_type`; Sheets as CSV and Slides as plain text; anything else downloads byte-exact.
        `name` is the file's own Drive name, never the export filename. `sha256` hashes the delivered bytes.
        `include_doc_ast` adds `doc_ast` (docs_get_json, every tab) for Google Docs.
        Never `docs_export`: that is the slow, job-tracked path. Raises PayloadTooLargeError over the Worker's cap."""
        file_id = extract_drive_id(file)

        def go(a: str | None) -> dict:
            meta = self.tool("get_file_metadata", self._args({"fileId": file_id}, a))
            source = meta.get("mimeType") or ""
            declared_size = meta.get("size")
            if declared_size is not None:
                try:
                    if int(declared_size) > MAX_DRIVE_BYTES:
                        raise PayloadTooLargeError(f"file size {declared_size} exceeds 15 MB ceiling ({MAX_DRIVE_BYTES} bytes)")
                except (ValueError, TypeError):
                    pass
            args: dict = {"fileId": file_id}
            if source == GOOGLE_DOC:
                args["exportMimeType"] = export_mime_type
            elif source in EXPORT_AS:
                args["exportMimeType"] = EXPORT_AS[source]
            try:
                d = self.tool("drive_download_base64", self._args(args, a))
            except WorkerError as e:
                if "File too large" in str(e):
                    raise PayloadTooLargeError(str(e)) from e
                raise
            raw_b64 = "".join((d.get("contentBase64") or "").split())
            if len(raw_b64) > _MAX_DRIVE_B64_LEN:
                raise PayloadTooLargeError(f"encoded payload exceeds 15 MB ceiling ({MAX_DRIVE_BYTES} bytes)")
            try:
                raw = base64.b64decode(raw_b64, validate=True)
            except (ValueError, binascii.Error) as e:
                raise WorkerError(f"invalid base64 payload for {file_id}: {e}") from e
            if len(raw) > MAX_DRIVE_BYTES:
                raise PayloadTooLargeError(f"file size {len(raw)} exceeds 15 MB ceiling ({MAX_DRIVE_BYTES} bytes)")
            delivered = d.get("mimeType") or source
            out = {
                "account": a, "file_id": file_id, "name": meta.get("name") or d.get("name"),
                "source_mime_type": source, "delivered_mime_type": delivered, "mime_type": delivered,
                "exported": bool(d.get("exported")), "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                "md5": d.get("md5Checksum"), "modified_time": d.get("modifiedTime") or meta.get("modifiedTime"),
                "content": raw,
                "text": raw.decode("utf-8", "replace") if delivered.startswith("text/") else None,
            }
            if include_doc_ast and source == GOOGLE_DOC:
                out["doc_ast"] = self._doc_ast(file_id, a)
            return out

        return self._first_account(account, go)[1]

    def _doc_ast(self, doc_id: str, a: str | None) -> dict:
        d = self.tool("docs_get_json", self._args({"documentId": doc_id}, a))
        if not isinstance(d.get("tabs"), list):
            raise WorkerError(f"docs_get_json returned no tabs for {doc_id}")
        return d

    def get_doc_ast(self, doc: str, account: str | None = None) -> dict:
        """A Google Doc's raw structure with every tab. `docs_get_json` always reads with
        includeTabsContent=true; a result with no `tabs` means that stopped being true, so fail loudly."""
        doc_id = extract_drive_id(doc)

        return self._first_account(account, lambda a: {**self._doc_ast(doc_id, a), "account": a})[1]

    def check_drive_gateway(self, account: str | None = None) -> dict:
        """Verify Drive OAuth + MCP gateway by reading metadata for the Drive root."""
        acc, meta = self._first_account(account, lambda a: self.tool("get_file_metadata", self._args({"fileId": "root"}, a)))
        return {"account": acc, "root_id": meta.get("id")}
