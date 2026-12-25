"""Drive id handling. Google's APIs key off the bare id, never the URL (same rule as the Worker's `extractGoogleId`)."""
from __future__ import annotations

import re
from urllib.parse import parse_qs, urlparse

_BARE_ID = re.compile(r"^[A-Za-z0-9_-]{25,80}$")
_HOSTS = ("drive.google.com", "docs.google.com")
# /folders/<id>, /d/<id> (file, document, spreadsheets, presentation, forms), /document/d/<id>/edit,
# and a published form's /forms/d/e/<id>/viewform
_PATH_ID = re.compile(r"/(?:folders|d(?:/e)?)/([A-Za-z0-9_-]{25,80})(?:/|$)")


def extract_drive_id(value: str) -> str:
    """Return the Drive id from a bare id or a Drive/Docs URL; raise ValueError for anything else."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("empty Drive reference")
    v = value.strip()
    if _BARE_ID.match(v):
        return v
    if "/" not in v and "?" not in v:
        raise ValueError(f"not a Drive id or URL: {v[:80]!r}")
    u = urlparse(v if "://" in v else f"https://{v}")
    if (u.hostname or "") not in _HOSTS:
        raise ValueError(f"not a Drive or Docs URL: {v[:80]!r}")
    m = _PATH_ID.search(u.path)
    if m:
        return m.group(1)
    for cand in parse_qs(u.query).get("id", []):
        if _BARE_ID.match(cand):
            return cand
    raise ValueError(f"no Drive id found in URL: {v[:80]!r}")
