"""Routing rules: the "advanced filters" that decide what gets embedded (pure, no I/O).

A rule is {target, enabled, priority, conditions, actions}. Conditions are ANDed; each list
condition is an OR over its entries. Rules are applied in priority order (low number first);
actions merge, a later rule never turns an earlier `True` off.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import logging
from typing import Any

from .drive import extract_drive_id

log = logging.getLogger("gws_ingest.rules")


@dataclass
class MailFacts:
    sender: str = ""
    to: str = ""
    subject: str = ""
    body: str = ""
    labels: list[str] = field(default_factory=list)


@dataclass
class Decision:
    index: bool = False
    embed: bool = False
    extract_attachments: bool = False
    project_key: str | None = None
    add_labels: list[str] = field(default_factory=list)
    matched_rule_ids: list[int] = field(default_factory=list)


def _any_in(needles: list[str], hay: str) -> bool:
    h = hay.lower()
    return any(n.lower() in h for n in needles if n)


def matches(cond: dict[str, Any], f: MailFacts) -> bool:
    """True when every present condition holds. An empty condition set matches nothing:
    a rule with no conditions is a mistake, not "everything"."""
    checks: list[bool] = []
    if cond.get("from"):
        checks.append(_any_in(cond["from"], f.sender))
    if cond.get("to"):
        checks.append(_any_in(cond["to"], f.to))
    if cond.get("subjectContains"):
        checks.append(_any_in(cond["subjectContains"], f.subject))
    if cond.get("bodyContains"):
        checks.append(_any_in(cond["bodyContains"], f.body))
    if cond.get("labels"):
        have = {x.upper() for x in f.labels}
        checks.append(any(x.upper() in have for x in cond["labels"]))
    return bool(checks) and all(checks)


def decide(rules: list[dict[str, Any]], f: MailFacts) -> Decision:
    d = Decision()
    for r in sorted((r for r in rules if r.get("enabled", True) and r.get("target") == "gmail"), key=lambda r: (r.get("priority", 100), r.get("id", 0))):
        if not matches(r.get("conditions") or {}, f):
            continue
        a = r.get("actions") or {}
        d.matched_rule_ids.append(r["id"])
        d.index = d.index or bool(a.get("index", True))
        d.embed = d.embed or bool(a.get("embed", False))
        d.extract_attachments = d.extract_attachments or bool(a.get("extractAttachments", False))
        d.project_key = d.project_key or a.get("projectKey")
        d.add_labels += [x for x in a.get("addLabels", []) if x not in d.add_labels]
    return d


@dataclass
class DriveRuleTarget:
    rule_id: int
    folder_ids: list[str] = field(default_factory=list)
    file_ids: list[str] = field(default_factory=list)
    project_key: str = "google-workspace-mcp"
    maestro_issue_id: int | None = None


def _as_str_list(val: Any) -> list[str]:
    if isinstance(val, str):
        return [val] if val.strip() else []
    if isinstance(val, list):
        return [str(v) for v in val if isinstance(v, str) and v.strip()]
    return []


def _safe_extract_ids(raw_values: list[str], rule_id: Any, kind: str) -> list[str]:
    out: list[str] = []
    for raw in raw_values:
        try:
            out.append(extract_drive_id(raw))
        except ValueError as e:
            log.warning("skipping malformed %s ref in drive rule %s (%r): %s", kind, rule_id, raw[:80], e)
    return out


def _safe_int(val: Any, rule_id: Any, field_name: str) -> int | None:
    if val is None or val == "":
        return None
    try:
        return int(val)
    except (ValueError, TypeError) as e:
        log.warning("ignoring invalid %s in drive rule %s (%r): %s", field_name, rule_id, val, e)
        return None


def drive_rules_for_account(
    rules: list[dict[str, Any]], account: str, *, is_primary: bool = True,
) -> list[DriveRuleTarget]:
    """Extract enabled `target == 'drive'` rules applicable to `account` in priority order.

    Unscoped rules (no `account`/`accounts` condition) only run when `is_primary=True` so
    multi-account polling does not enqueue duplicate pulls for every configured account."""
    targets: list[DriveRuleTarget] = []
    acc_lower = account.lower()
    ordered = sorted(
        (r for r in rules if r.get("enabled", True) and r.get("target") == "drive"),
        key=lambda r: (r.get("priority", 100), r.get("id", 0)),
    )
    for r in ordered:
        rid = r.get("id")
        cond = r.get("conditions") or {}
        acc_filter = _as_str_list(cond.get("account")) + _as_str_list(cond.get("accounts"))
        if acc_filter:
            if acc_lower not in {a.lower() for a in acc_filter}:
                continue
        elif not is_primary:
            continue
        raw_folders = _as_str_list(cond.get("folderId")) + _as_str_list(cond.get("folderIds")) + _as_str_list(cond.get("folders"))
        raw_files = _as_str_list(cond.get("fileId")) + _as_str_list(cond.get("fileIds")) + _as_str_list(cond.get("files"))
        folder_ids = _safe_extract_ids(raw_folders, rid, "folder")
        file_ids = _safe_extract_ids(raw_files, rid, "file")
        if not folder_ids and not file_ids:
            continue
        act = r.get("actions") or {}
        targets.append(
            DriveRuleTarget(
                rule_id=rid,
                folder_ids=folder_ids,
                file_ids=file_ids,
                project_key=str(act.get("projectKey") or "google-workspace-mcp"),
                maestro_issue_id=_safe_int(act.get("maestroIssueId"), rid, "maestroIssueId"),
            )
        )
    return targets
