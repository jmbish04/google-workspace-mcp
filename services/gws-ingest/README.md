# gws-ingest

Polls Gmail and Google Drive (through the Cloudflare Worker MCP gateway), applies routing rules, and embeds mail, attachments, and Drive documents into Postgres schema `gws`. Plan: `docs/gmail-postgres-plan.md`.

- **Host:** LXC 156 (`192.168.1.234:8765`)
- **Systemd unit:** `gws-ingest`
- **Code directory:** `/opt/gws-ingest`
- **Environment file:** `/etc/gws-ingest.env` (mode `0600`)
- **Embeddings:** `@cf/baai/bge-m3` (1,024 dims) via Core Guardian (`CLOUDFLARE_AI_GATEWAY_TOKEN`).
- **Cloudflare VPC & Hosted Health Dashboard:** Exposed privately to the Cloudflare Worker via the `GWS_INGEST` VPC service binding (`http://192.168.1.234:8765` over tunnel `74451ffa-0481-4f01-8fbc-9149214c714e`). Both `http://192.168.1.234:8765/api/health` (LAN) and `/health` on the hosted Worker (backed by `GET /api/gsuite-health` and `POST /api/health/run`) surface live daemon, Hyperdrive Postgres (`gws.drive_files`, `gws.file_contents`, `gws.gmail_messages`, `gws.ingest_jobs`), and Worker binding status.

## Authentication

All `/drive/*`, `/search`, and `/rules` routes require constant-time bearer authentication (`hmac.compare_digest`):

```http
Authorization: Bearer <GWS_INGEST_API_KEY or WORKER_API_KEY>
```

Missing or invalid tokens return `401 Unauthorized`.

## `GWS_ACCOUNTS` Multi-Account Resolution

`GWS_ACCOUNTS` is a comma-separated list of Google accounts (for example `work@company.test,personal@gmail.com`).

- **Explicit `account`:** When a request or `drive_pull` job specifies `account`, only that account is used (`as_user`).
- **Omitted `account`:** Accounts in `GWS_ACCOUNTS` are tried in order:
  - For folder listings (`/drive/folders/list`, `/drive/folders/{folder_id}/files`), each account verifies folder visibility with `get_file_metadata` (a 404 for invisible folders) and then runs `drive_folder_tree`. Because Drive's `files.list` returns an empty `200` for folders the caller cannot list children of, an empty result on any account except the last falls back to the next account; only the last account's empty listing is treated as authoritative.
  - For file pulls and Doc ASTs (`/drive/files/pull`, `/drive/files/{file_id}/content`, `/drive/docs/{doc_id}/ast`), the first account that can read the file wins.
  - A `413` (`PayloadTooLargeError`, > 15 MB) never retries subsequent accounts because the file size is identical across accounts.
- **Empty `GWS_ACCOUNTS`:**
  - For direct `/drive/*` HTTP routes (`WorkerClient`), empty `GWS_ACCOUNTS` falls back to the Worker's default identity without `as_user`.
  - For the background poller (`main.poll_all()`), `GWS_ACCOUNTS` is iterated directly — when `GWS_ACCOUNTS` is empty, `poll_all()` performs 0 polls (configure at least one account in `GWS_ACCOUNTS` to enable background Gmail/Drive rule polling).

## Endpoints

### Health Checks

- `GET /api/health` — Canonical JSON health check across `postgres` (`messages`, `chunks`, `drive_files`, `file_contents`, `ingest_jobs`, `backlog`, `errored`), `guardian_embeddings`, `worker`, and `drive_gateway`. Returns `200` when all checks pass or `503` when any check (including `drive_gateway`) fails.
- `GET /health` — Content-negotiated health endpoint:
  - `Accept: application/json` (or default) → JSON matching `/api/health`.
  - `Accept: text/html` → Dark HTML status dashboard.

```bash
curl -sS -H "Accept: application/json" http://192.168.1.234:8765/api/health | jq .
curl -sS -H "Accept: text/html" http://192.168.1.234:8765/health
```

### Drive Routes

All `/drive/*` endpoints accept either a bare Drive/Docs ID (`[A-Za-z0-9_-]{25,80}`) or a full `drive.google.com` / `docs.google.com` URL. Malformed references return `422`. Downloads/exports over **15 MB** (`15,728,640` bytes) return `413`.

#### `POST /drive/folders/list`

Recursively lists files under a Drive folder (`max_depth` `1..5`, default `5`; `max_nodes` `1..5000`, default `2000`).

```bash
curl -sS -X POST http://192.168.1.234:8765/drive/folders/list \
  -H "Authorization: Bearer $WORKER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "folder": "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789",
    "max_depth": 3,
    "include_folders": false
  }' | jq .
```

Response (`200`):

```json
{
  "account": "personal@gmail.com",
  "folder_id": "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789",
  "truncated": false,
  "files": [
    {
      "id": "2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789",
      "name": "Master Resume",
      "mimeType": "application/vnd.google-apps.document",
      "md5Checksum": null,
      "size": null,
      "modifiedTime": "2026-12-01T00:00:00Z",
      "parents": ["1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"],
      "path": "Master Resume",
      "isFolder": false
    }
  ]
}
```

#### `GET /drive/folders/{folder_id}/files`

GET equivalent for listing a folder by ID (`account`, `max_depth`, `max_nodes`, `include_folders`, `mime_types` query params).

```bash
curl -sS -H "Authorization: Bearer $WORKER_API_KEY" \
  "http://192.168.1.234:8765/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789/files?max_depth=5" | jq .
```

#### `POST /drive/files/pull`

Downloads a file or exports a Google-native file (Google Docs → `export_mime_type` default `text/markdown`, Sheets → `text/csv`, Slides → `text/plain`). Preserves `source_mime_type` separately from `delivered_mime_type`.

```bash
curl -sS -X POST http://192.168.1.234:8765/drive/files/pull \
  -H "Authorization: Bearer $WORKER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "file": "https://docs.google.com/document/d/2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789/edit",
    "export_mime_type": "text/markdown",
    "include_doc_ast": false
  }' | jq .
```

Response (`200`):

```json
{
  "account": "personal@gmail.com",
  "file_id": "2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789",
  "name": "Master Resume",
  "source_mime_type": "application/vnd.google-apps.document",
  "delivered_mime_type": "text/markdown",
  "mime_type": "text/markdown",
  "exported": true,
  "size": 1240,
  "sha256": "...",
  "md5": null,
  "modified_time": "2026-12-01T00:00:00Z",
  "text": "# Master Resume\n...",
  "content_base64": "IyBNYXN0ZXIgUmVzdW1lCg=="
}
```

#### `GET /drive/files/{file_id}/content`

GET equivalent of `/drive/files/pull` (`account`, `export_mime_type`, `include_doc_ast`, `raw=true|false` query params).

```bash
curl -sS -H "Authorization: Bearer $WORKER_API_KEY" \
  "http://192.168.1.234:8765/drive/files/2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789/content" | jq .
```

#### `GET /drive/docs/{doc_id}/ast`

Fetches the raw Google Docs JSON AST (`includeTabsContent=true`) with every tab.

```bash
curl -sS -H "Authorization: Bearer $WORKER_API_KEY" \
  "http://192.168.1.234:8765/drive/docs/2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789/ast" | jq .
```

### Error Codes

| Status | Meaning |
| --- | --- |
| `401` | Missing or invalid bearer token |
| `413` | File exceeds the 15 MB (`15,728,640` bytes) ceiling |
| `422` | Malformed Drive ID/URL, non-folder passed to folder list, or `max_depth` outside `1..5` |
| `502` | Upstream Cloudflare Worker / Google Drive MCP gateway error |
| `503` | `/health` or `/api/health` failed (`postgres`, `guardian_embeddings`, `worker`, or `drive_gateway`) |

## LXC 156 Runbook & Backups

### Backup before deploy (`colby-data`)

Before mutating `/opt/gws-ingest` or `/etc/gws-ingest.env` on LXC 156, snapshot the current deployment/config to the off-repo backup store:

```bash
BACKUP_DIR=$(colby-data path google-workspace-mcp backups)
ssh root@pve "pct exec 156 -- tar -czf - -C /opt gws-ingest -C /etc gws-ingest.env" > "$BACKUP_DIR/lxc156-gws-ingest-pre-deploy.tar.gz"
colby-data put google-workspace-mcp backups "$BACKUP_DIR/lxc156-gws-ingest-pre-deploy.tar.gz" --label "pre-deploy-lxc156"
```

### Deploy to LXC 156

```bash
tar --exclude='.venv' --exclude='__pycache__' --exclude='.pytest_cache' -czf /tmp/gws-ingest.tar.gz -C services/gws-ingest .
scp /tmp/gws-ingest.tar.gz root@pve:/tmp/gws-ingest.tar.gz
ssh root@pve "pct push 156 /tmp/gws-ingest.tar.gz /tmp/gws-ingest.tar.gz && \
  pct exec 156 -- bash -lc 'tar -xzf /tmp/gws-ingest.tar.gz -C /opt/gws-ingest && cd /opt/gws-ingest && uv sync && systemctl restart gws-ingest && systemctl status gws-ingest --no-pager'"
```

### Verify live on LXC 156

```bash
curl -fsS http://192.168.1.234:8765/api/health | jq .
```

## Tests

```bash
cd services/gws-ingest
uv run pytest -v
# With Postgres integration tests:
GWS_TEST_PG_DSN=postgresql://... uv run pytest -v
```
