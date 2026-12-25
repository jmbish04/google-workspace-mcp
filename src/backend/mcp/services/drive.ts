import { convertibleMime, toMarkdown } from "@/backend/lib/to-markdown";

import { googleFetch, googleJson } from "../googleClient";

export type DriveFile = {
  id: string;
  name: string;
  mimeType: string;
  webViewLink?: string;
  modifiedTime?: string;
};
export type DrivePermission = {
  id: string;
  type: string;
  role: string;
  emailAddress?: string;
  domain?: string;
  displayName?: string;
  /** For `type: "anyone"` / `"domain"`: false ⇒ link-only (not searchable). */
  allowFileDiscovery?: boolean;
};
/** A Drive user/owner profile (subset of the People-ish shape Drive returns). */
export type DriveUser = { displayName?: string; emailAddress?: string; photoLink?: string };

/** A node (file or folder) returned by a listing, optionally carrying its permissions. */
export type DriveNode = {
  id: string;
  name: string;
  mimeType: string;
  webViewLink?: string;
  parents?: string[];
  shared?: boolean;
  permissions?: DrivePermission[];
  /** md5 hash — present only for binary files (not folders / Google-native docs). */
  md5Checksum?: string;
  /** Byte size as a string — absent for folders / Google-native docs. */
  size?: string;
  /** Direct-download link — present only for binary files (not folders / Google-native docs). */
  webContentLink?: string;
  createdTime?: string;
  modifiedTime?: string;
  viewedByMeTime?: string;
  sharedWithMeTime?: string;
  /** Storage quota this file consumes, as a string of bytes. */
  quotaBytesUsed?: string;
  owners?: DriveUser[];
  /** The user who explicitly shared the file (present on shared-with-me items). */
  sharingUser?: DriveUser;
  trashed?: boolean;
  starred?: boolean;
  /** True when this file itself was trashed (vs inheriting trash from a parent). */
  explicitlyTrashed?: boolean;
};

/** Largest PDF/Office file {@link DriveService.readContent} converts (isolate memory). */
const MAX_CONVERT_BYTES = 25 * 1024 * 1024;

export const FOLDER_MIME = "application/vnd.google-apps.folder";

/**
 * Escape a value for use inside a Drive `q` string literal. Backslash MUST be
 * escaped before the quote, otherwise a segment like `a\` or `a\' and '1'='1`
 * (reachable from user-supplied folder-path segments) produces a malformed or
 * attacker-shaped query.
 */
export function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

const BASE = "https://www.googleapis.com/drive/v3";
const UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FIELDS = "files(id,name,mimeType,webViewLink),nextPageToken";
const PERMISSION_FIELDS = "id,type,role,emailAddress,domain,displayName,allowFileDiscovery";

// Google Docs editor formats can't be downloaded directly; export them to a plain-text-ish equivalent instead.
const EXPORT_MIME: Record<string, string> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};

export class DriveService {
  constructor(
    private env: Env,
    private sub: string,
  ) {}

  async search(q?: string, pageSize = 20): Promise<{ files: DriveFile[] }> {
    const parts = [
      `pageSize=${encodeURIComponent(String(pageSize))}`,
      `fields=${encodeURIComponent(FIELDS)}`,
      `spaces=${encodeURIComponent("drive")}`,
    ];
    if (q) {
      parts.push(`q=${encodeURIComponent(q)}`);
    }
    const url = `${BASE}/files?${parts.join("&")}`;
    return googleJson<{ files: DriveFile[] }>(this.env, this.sub, url);
  }

  async get(fileId: string): Promise<DriveFile> {
    const params = new URLSearchParams({ fields: "id,name,mimeType,webViewLink" });
    return googleJson<DriveFile>(this.env, this.sub, `${BASE}/files/${fileId}?${params}`);
  }

  /** Read a file's `description` field (empty string when unset). */
  async getDescription(fileId: string): Promise<string> {
    const params = new URLSearchParams({ fields: "description", supportsAllDrives: "true" });
    const m = await googleJson<{ description?: string }>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}?${params}`,
    );
    return m.description ?? "";
  }

  /** Overwrite a file's `description` field. */
  async setDescription(fileId: string, description: string): Promise<void> {
    const params = new URLSearchParams({ fields: "id", supportsAllDrives: "true" });
    await googleJson(this.env, this.sub, `${BASE}/files/${fileId}?${params}`, {
      method: "PATCH",
      body: JSON.stringify({ description }),
    });
  }

  /** Parent folder ids of a file (empty when the file lives in My Drive root). */
  async getParents(fileId: string): Promise<string[]> {
    const params = new URLSearchParams({ fields: "parents", supportsAllDrives: "true" });
    const meta = await googleJson<{ parents?: string[] }>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}?${params}`,
    );
    return meta.parents ?? [];
  }

  /** Name / mimeType / byte size / view link — for deciding attach-vs-link. */
  async getContentMeta(
    fileId: string,
  ): Promise<{ id: string; name: string; mimeType: string; size: number; webViewLink?: string }> {
    const params = new URLSearchParams({
      fields: "id,name,mimeType,size,webViewLink",
      supportsAllDrives: "true",
    });
    const m = await googleJson<{
      id: string;
      name: string;
      mimeType: string;
      size?: string;
      webViewLink?: string;
    }>(this.env, this.sub, `${BASE}/files/${fileId}?${params}`);
    return {
      id: m.id,
      name: m.name,
      mimeType: m.mimeType,
      size: Number(m.size ?? 0),
      webViewLink: m.webViewLink,
    };
  }

  /** Download a file's raw bytes (alt=media). For binary attachments. */
  async downloadBytes(fileId: string): Promise<Uint8Array> {
    const res = await googleFetch(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}?alt=media&supportsAllDrives=true`,
    );
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Export a Google-native file (Doc/Sheet/Slides) to raw bytes of the given mimeType. */
  async exportBytes(fileId: string, mimeType: string): Promise<Uint8Array> {
    const params = new URLSearchParams({ mimeType });
    const res = await googleFetch(this.env, this.sub, `${BASE}/files/${fileId}/export?${params}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Parents + last-modified time in one call (for export provenance). */
  async getLocationInfo(fileId: string): Promise<{ parents: string[]; modifiedTime?: string }> {
    const params = new URLSearchParams({
      fields: "parents,modifiedTime",
      supportsAllDrives: "true",
    });
    const meta = await googleJson<{ parents?: string[]; modifiedTime?: string }>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}?${params}`,
    );
    return { parents: meta.parents ?? [], modifiedTime: meta.modifiedTime };
  }

  async createFolder(name: string, parentId?: string): Promise<DriveFile> {
    return googleJson<DriveFile>(
      this.env,
      this.sub,
      `${BASE}/files?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`,
      {
        method: "POST",
        body: JSON.stringify({
          name,
          mimeType: "application/vnd.google-apps.folder",
          parents: parentId ? [parentId] : undefined,
        }),
      },
    );
  }

  /** Free Drive bytes for this account (limit − usage; MAX_SAFE for unlimited). */
  async getStorageFree(): Promise<number> {
    const about = await googleJson<{ storageQuota?: { limit?: string; usage?: string } }>(
      this.env,
      this.sub,
      `${BASE}/about?fields=storageQuota`,
    );
    const q = about.storageQuota ?? {};
    if (!q.limit) return Number.MAX_SAFE_INTEGER;
    return Math.max(0, Number(q.limit) - Number(q.usage ?? 0));
  }

  /** Find a top-level folder by name, or create it. Returns its id. */
  async findOrCreateFolder(name: string): Promise<string> {
    const q = `name='${escapeDriveQuery(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const { files } = await this.search(q, 1);
    if (files[0]) return files[0].id;
    return (await this.createFolder(name)).id;
  }

  /** Export a Google file to binary bytes (e.g. application/pdf). */
  async exportBinary(fileId: string, mimeType: string): Promise<Uint8Array> {
    const res = await googleFetch(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}/export?mimeType=${encodeURIComponent(mimeType)}`,
    );
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Convert an Office file (docx/xlsx/pptx) to its Google-native equivalent via copy. */
  async convertToGoogle(fileId: string, name?: string, parentId?: string): Promise<DriveFile> {
    const meta = await this.get(fileId);
    const target: Record<string, string> = {
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        "application/vnd.google-apps.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
        "application/vnd.google-apps.spreadsheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation":
        "application/vnd.google-apps.presentation",
    };
    const mimeType = target[meta.mimeType ?? ""];
    if (!mimeType)
      throw new Error(`Not a convertible Office file (mimeType: ${meta.mimeType ?? "unknown"}).`);
    return googleJson<DriveFile>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}/copy?fields=id,name,mimeType,webViewLink`,
      {
        method: "POST",
        body: JSON.stringify({
          name: name ?? meta.name,
          mimeType,
          parents: parentId ? [parentId] : undefined,
        }),
      },
    );
  }

  /**
   * Upload raw bytes as a Drive file (metadata create + media PATCH).
   *
   * ponytail: simple `uploadType=media` buffers the whole body in memory — fine
   * for the modest cap the callers enforce; switch to a resumable upload if
   * large files are ever needed. If the media PATCH fails we delete the 0-byte
   * metadata file so a failed upload never leaves an orphan behind.
   */
  async uploadBinary(
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    parentId?: string,
  ): Promise<DriveFile> {
    const meta = await googleJson<DriveFile>(
      this.env,
      this.sub,
      `${BASE}/files?fields=id,name,webViewLink&supportsAllDrives=true`,
      {
        method: "POST",
        body: JSON.stringify({ name, mimeType, parents: parentId ? [parentId] : undefined }),
      },
    );
    try {
      await googleFetch(
        this.env,
        this.sub,
        `${UPLOAD_BASE}/files/${meta.id}?uploadType=media&supportsAllDrives=true`,
        {
          method: "PATCH",
          headers: { "content-type": mimeType },
          body: bytes as unknown as BodyInit,
        },
      );
    } catch (e) {
      await googleFetch(this.env, this.sub, `${BASE}/files/${meta.id}?supportsAllDrives=true`, {
        method: "DELETE",
      }).catch(() => {});
      throw e;
    }
    return meta;
  }

  /**
   * Import a Markdown string as a NEW native Google Doc via Drive's own
   * converter (metadata mimeType = Google Doc, media = text/markdown). High
   * fidelity — Google handles headings, tables, lists, etc. Creates a new file
   * only; to append Markdown into an existing doc use the Docs batchUpdate path.
   */
  async createDocFromMarkdown(
    name: string,
    markdown: string,
    parentId?: string,
  ): Promise<DriveFile> {
    const boundary = "-------314159265358979323846";
    const metadata = {
      name,
      mimeType: "application/vnd.google-apps.document",
      parents: parentId ? [parentId] : undefined,
    };
    const body =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: text/markdown; charset=UTF-8\r\n\r\n` +
      `${markdown}\r\n` +
      `--${boundary}--`;
    return googleJson<DriveFile>(
      this.env,
      this.sub,
      `${UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,webViewLink`,
      {
        method: "POST",
        headers: { "content-type": `multipart/related; boundary=${boundary}` },
        body,
      },
    );
  }

  async copy(fileId: string, name: string, parentId?: string): Promise<DriveFile> {
    return googleJson<DriveFile>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}/copy?fields=id,name,mimeType,webViewLink`,
      {
        method: "POST",
        body: JSON.stringify({ name, parents: parentId ? [parentId] : undefined }),
      },
    );
  }

  async createFile(
    name: string,
    mimeType: string,
    content: string,
    parentId?: string,
  ): Promise<DriveFile> {
    const boundary = "-------314159265358979323846";
    const metadata = { name, mimeType, parents: parentId ? [parentId] : undefined };
    const body =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n` +
      `${content}\r\n` +
      `--${boundary}--`;
    return googleJson<DriveFile>(
      this.env,
      this.sub,
      `${UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,webViewLink`,
      {
        method: "POST",
        headers: { "content-type": `multipart/related; boundary=${boundary}` },
        body,
      },
    );
  }

  async downloadContent(fileId: string): Promise<{ content: string }> {
    const res = await googleFetch(this.env, this.sub, `${BASE}/files/${fileId}?alt=media`);
    return { content: await res.text() };
  }

  /**
   * Read a Drive file as text. Google-native files are exported; PDF, Office,
   * OpenDocument and Numbers files are converted to Markdown (`convertedFrom`
   * holds the original type); anything else is returned as raw text.
   *
   * @param fileId - Drive file id
   * @returns the text, its MIME type, and how it was produced
   * @throws when a document is too large, damaged, or has no text layer
   */
  async readContent(
    fileId: string,
  ): Promise<{ content: string; mimeType: string; exported: boolean; convertedFrom?: string }> {
    const meta = await googleJson<{ mimeType: string; name: string; size?: string }>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}?fields=mimeType,name,size`,
    );
    if (meta.mimeType.startsWith("application/vnd.google-apps.")) {
      const exportMime = EXPORT_MIME[meta.mimeType] ?? "text/plain";
      const res = await googleFetch(
        this.env,
        this.sub,
        `${BASE}/files/${fileId}/export?mimeType=${encodeURIComponent(exportMime)}`,
      );
      return { content: await res.text(), mimeType: exportMime, exported: true };
    }
    if (convertibleMime(meta.mimeType, meta.name)) {
      if (Number(meta.size ?? 0) > MAX_CONVERT_BYTES) {
        throw new Error(`${meta.name} is too large to convert (${meta.size} bytes; max ${MAX_CONVERT_BYTES}).`);
      }
      const bytes = await this.downloadBytes(fileId);
      const content = await toMarkdown(this.env, { bytes, mimeType: meta.mimeType, filename: meta.name });
      if (content === null) {
        throw new Error(
          `${meta.name} has no text layer (probably a scan). Use drive_download_base64 to get the original file.`,
        );
      }
      return { content, mimeType: "text/markdown", exported: false, convertedFrom: meta.mimeType };
    }
    const res = await googleFetch(this.env, this.sub, `${BASE}/files/${fileId}?alt=media`);
    return { content: await res.text(), mimeType: meta.mimeType, exported: false };
  }

  async listRecent(pageSize = 20): Promise<{ files: DriveFile[] }> {
    const fields = "files(id,name,mimeType,modifiedTime,webViewLink)";
    const url = `${BASE}/files?orderBy=${encodeURIComponent("modifiedTime desc")}&pageSize=${encodeURIComponent(String(pageSize))}&fields=${encodeURIComponent(fields)}`;
    return googleJson<{ files: DriveFile[] }>(this.env, this.sub, url);
  }

  async getPermissions(fileId: string): Promise<{ permissions: DrivePermission[] }> {
    const fields = `permissions(${PERMISSION_FIELDS})`;
    return googleJson<{ permissions: DrivePermission[] }>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}/permissions?fields=${encodeURIComponent(fields)}`,
    );
  }

  /**
   * List the direct children of a folder. Requests each child's `permissions`
   * inline so a recursive audit needs one list call per folder instead of an
   * extra permissions call per file.
   */
  async listChildren(
    folderId: string,
    opts: { pageToken?: string; pageSize?: number } = {},
  ): Promise<{ files: DriveNode[]; nextPageToken?: string }> {
    const fields =
      `nextPageToken,files(id,name,mimeType,webViewLink,webContentLink,parents,shared,starred,trashed,explicitlyTrashed,` +
      `md5Checksum,size,quotaBytesUsed,createdTime,modifiedTime,viewedByMeTime,sharedWithMeTime,` +
      `owners(displayName,emailAddress,photoLink),sharingUser(displayName,emailAddress,photoLink),` +
      `permissions(${PERMISSION_FIELDS}))`;
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed=false`,
      fields,
      pageSize: String(opts.pageSize ?? 100),
      spaces: "drive",
    });
    if (opts.pageToken) params.set("pageToken", opts.pageToken);
    return googleJson<{ files: DriveNode[]; nextPageToken?: string }>(
      this.env,
      this.sub,
      `${BASE}/files?${params}`,
    );
  }

  /**
   * List the FOLDERS directly inside a folder, with minimal fields.
   *
   * Deliberately separate from {@link listChildren}: that one requests full
   * ACLs and owner blocks for every child, which is ruinous at the root of a
   * Drive holding thousands of loose files (measured: a root walk that way
   * times out). Here the folder filter runs server-side, so the loose files
   * never come back at all.
   *
   * @param folderId - Parent folder id, or `"root"` for My Drive
   * @returns Every child folder, paged through to the end
   * @example
   * const tops = await drive.listChildFolders("root");
   */
  async listChildFolders(folderId: string): Promise<{ id: string; name: string }[]> {
    const out: { id: string; name: string }[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q: `'${folderId}' in parents and trashed=false and mimeType='${FOLDER_MIME}'`,
        fields: "nextPageToken,files(id,name)",
        pageSize: "200",
        spaces: "drive",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const page = await googleJson<{
        files?: { id: string; name: string }[];
        nextPageToken?: string;
      }>(this.env, this.sub, `${BASE}/files?${params}`);
      out.push(...(page.files ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** Remove a single permission from a file/folder. */
  async deletePermission(fileId: string, permissionId: string): Promise<void> {
    await googleFetch(this.env, this.sub, `${BASE}/files/${fileId}/permissions/${permissionId}`, {
      method: "DELETE",
    });
  }

  /** Find a child folder by exact name under a parent, or create it. Returns its id. */
  async findOrCreateChildFolder(name: string, parentId: string): Promise<string> {
    const q = `name='${escapeDriveQuery(name)}' and '${parentId}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`;
    const { files } = await this.search(q, 1);
    if (files[0]) return files[0].id;
    return (await this.createFolder(name, parentId)).id;
  }

  /**
   * Resolve a `/`-separated folder path (e.g. `"Clients/Acme/2026"`) under
   * `rootId` (default My Drive root), creating any missing segment. Returns the
   * id of the deepest folder — the target parent for an upload. Each level is
   * find-or-create so repeat calls converge on the same tree.
   */
  async resolveFolderPath(path: string, rootId = "root"): Promise<string> {
    let parent = rootId;
    for (const seg of path
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean)) {
      parent = await this.findOrCreateChildFolder(seg, parent);
    }
    return parent;
  }

  async share(
    fileId: string,
    role: string,
    type: string,
    emailAddress?: string,
    sendNotificationEmail = false,
  ): Promise<DrivePermission> {
    const params = new URLSearchParams({
      fields: "id,role,type",
      sendNotificationEmail: String(sendNotificationEmail),
    });
    return googleJson<DrivePermission>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}/permissions?${params}`,
      {
        method: "POST",
        body: JSON.stringify({ role, type, ...(emailAddress ? { emailAddress } : {}) }),
      },
    );
  }

  async updateFile(
    fileId: string,
    opts: { name?: string; addParents?: string; removeParents?: string },
  ): Promise<DriveFile> {
    const params = new URLSearchParams({ fields: "id,name,parents" });
    if (opts.addParents) params.set("addParents", opts.addParents);
    if (opts.removeParents) params.set("removeParents", opts.removeParents);
    return googleJson<DriveFile>(this.env, this.sub, `${BASE}/files/${fileId}?${params}`, {
      method: "PATCH",
      body: JSON.stringify(opts.name !== undefined ? { name: opts.name } : {}),
    });
  }

  /** Move a file/folder to the trash (reversible; `trashed=false` restores it). */
  async trashFile(fileId: string, trashed = true): Promise<DriveFile> {
    return googleJson<DriveFile>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}?fields=id,name,trashed`,
      {
        method: "PATCH",
        body: JSON.stringify({ trashed }),
      },
    );
  }

  /**
   * Permanently delete a file (skips trash). Used by the Workspace Events E2E
   * probe so a `deleted`/`trashed` event can fire.
   *
   * @param fileId - Drive file id
   * @returns Resolves when Drive accepts the delete (204)
   * @throws GoogleApiError when Drive rejects the request
   */
  async deleteFile(fileId: string): Promise<void> {
    await googleFetch(this.env, this.sub, `${BASE}/files/${fileId}?supportsAllDrives=true`, {
      method: "DELETE",
    });
  }

  /** Move a file/folder into `targetFolderId`, detaching it from its current parents. */
  async moveFile(fileId: string, targetFolderId: string): Promise<DriveFile> {
    const meta = await googleJson<{ parents?: string[] }>(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}?fields=parents`,
    );
    const removeParents = (meta.parents ?? []).join(",");
    return this.updateFile(fileId, {
      addParents: targetFolderId,
      removeParents: removeParents || undefined,
    });
  }

  async exportFile(
    fileId: string,
    mimeType: string,
  ): Promise<{ content: string; mimeType: string }> {
    const res = await googleFetch(
      this.env,
      this.sub,
      `${BASE}/files/${fileId}/export?mimeType=${encodeURIComponent(mimeType)}`,
    );
    return { content: await res.text(), mimeType };
  }
}
