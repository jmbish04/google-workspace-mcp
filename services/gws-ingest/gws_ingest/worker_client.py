"""The Worker as Gmail gateway. The Worker holds the working Google grants, so the service
reads Gmail by calling its MCP `code_mode_run` with WORKER_API_KEY (callback over HTTPS).
Reading a thread this way also stores it in Postgres (the Worker's cache writes gws.*)."""
from __future__ import annotations

import base64
import json
from typing import Any, Callable

import httpx

from .config import Settings
from .drive import extract_drive_id


class WorkerError(RuntimeError):
    pass


GOOGLE_APPS = "application/vnd.google-apps."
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
            except WorkerError as e:
                last = e
        assert last is not None
        raise last

    @staticmethod
    def _args(args: dict, acc: str | None) -> dict:
        return {**args, "as_user": acc} if acc else args

    def list_folder_files(self, folder: str, account: str | None = None, limit: int = 100) -> dict:
        """Direct children of a Drive folder (id or URL): {"account", "folder_id", "files": [...]}."""
        folder_id = extract_drive_id(folder)
        q = f"'{folder_id}' in parents and trashed = false"
        acc, res = self._first_account(account, lambda a: self.tool("search_files", self._args({"query": q, "pageSize": min(limit, 100)}, a)))
        return {"account": acc, "folder_id": folder_id, "files": res.get("files", [])}

    def pull_file(self, file: str, account: str | None = None) -> dict:
        """Download one file's content. Reads metadata first because `drive_download_base64` reports the
        EXPORT mime type for Google-native files; the original is kept as `source_mime_type`.
        Never `docs_export`: that is the slow, job-tracked path."""
        file_id = extract_drive_id(file)

        def go(a: str | None) -> dict:
            meta = self.tool("get_file_metadata", self._args({"fileId": file_id}, a))
            source = meta.get("mimeType") or ""
            args: dict = {"fileId": file_id}
            if source in EXPORT_AS:
                args["exportMimeType"] = EXPORT_AS[source]
            d = self.tool("drive_download_base64", self._args(args, a))
            raw = base64.b64decode(d["contentBase64"])
            mime = d.get("mimeType") or source
            return {
                "account": a, "file_id": file_id, "name": d.get("name") or meta.get("name"),
                "source_mime_type": source, "mime_type": mime, "exported": bool(d.get("exported")),
                "size": len(raw), "md5": d.get("md5Checksum"), "modified_time": d.get("modifiedTime"),
                "content": raw,
                "text": raw.decode("utf-8", "replace") if mime.startswith("text/") else None,
            }

        return self._first_account(account, go)[1]

    def get_doc_ast(self, doc: str, account: str | None = None) -> dict:
        """A Google Doc's raw structure with every tab. `docs_get_json` always reads with
        includeTabsContent=true; a result with no `tabs` means that stopped being true, so fail loudly."""
        doc_id = extract_drive_id(doc)

        def go(a: str | None) -> dict:
            d = self.tool("docs_get_json", self._args({"documentId": doc_id}, a))
            if not isinstance(d.get("tabs"), list):
                raise WorkerError(f"docs_get_json returned no tabs for {doc_id}")
            return {**d, "account": a}

        return self._first_account(account, go)[1]
