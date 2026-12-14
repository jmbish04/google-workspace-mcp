from gws_ingest import jobs
from gws_ingest.chunking import chunk_text
from gws_ingest.rules import MailFacts, decide, drive_rules_for_account, matches

F = MailFacts(sender="Eloisa <eloisa@iproofing.test>", to="owner@mailbox.test", subject="COI for the roof", body="certificate of insurance attached", labels=["INBOX"])


def rule(i, cond, act, prio=100, enabled=True, target="gmail"):
    return {"id": i, "enabled": enabled, "priority": prio, "target": target, "conditions": cond, "actions": act}


def test_empty_conditions_match_nothing():
    assert not matches({}, F)
    assert decide([rule(1, {}, {"embed": True})], F).matched_rule_ids == []


def test_conditions_are_anded_lists_are_ored():
    assert matches({"from": ["iproofing.test", "other"], "subjectContains": ["COI"]}, F)
    assert not matches({"from": ["iproofing.test"], "subjectContains": ["invoice"]}, F)
    assert matches({"labels": ["inbox"]}, F)  # case-insensitive
    assert not matches({"labels": ["SENT"]}, F)


def test_actions_merge_in_priority_order_and_later_cannot_turn_off():
    rules = [
        rule(2, {"from": ["iproofing"]}, {"embed": False, "extractAttachments": True, "projectKey": "mr-roofing"}, prio=20),
        rule(1, {"subjectContains": ["coi"]}, {"embed": True, "addLabels": ["coi"]}, prio=10),
    ]
    d = decide(rules, F)
    assert d.matched_rule_ids == [1, 2]
    assert d.embed and d.extract_attachments and d.project_key == "mr-roofing" and d.add_labels == ["coi"]


def test_disabled_and_drive_rules_are_ignored():
    assert decide([rule(1, {"from": ["iproofing"]}, {"embed": True}, enabled=False)], F).matched_rule_ids == []
    assert decide([rule(1, {"from": ["iproofing"]}, {"embed": True}, target="drive")], F).matched_rule_ids == []


def test_chunking():
    assert chunk_text("") == [] and chunk_text("short") == ["short"]
    text = ("Sentence number one is here. " * 200).strip()
    cs = chunk_text(text, max_chars=500, overlap=50)
    assert len(cs) > 5 and all(len(c) <= 500 for c in cs)
    assert "".join(cs).replace(" ", "").count("Sentencenumberone") >= 200  # nothing dropped


def test_drive_rules_for_account_filters_normalizes_and_orders():
    fid = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789"
    doc = "2BcDeFgHiJkLmNoPqRsTuVwXyZ_0123456789"
    rules = [
        rule(1, {"from": ["a@b.com"]}, {"embed": True}, target="gmail"),
        rule(2, {"folderIds": [f"https://drive.google.com/drive/folders/{fid}"]}, {"projectKey": "core-resumes", "maestroIssueId": 42}, prio=20, target="drive"),
        rule(3, {"account": "other@gmail.com", "fileIds": [doc]}, {}, prio=10, target="drive"),
        rule(4, {"fileId": f"https://docs.google.com/document/d/{doc}/edit"}, {"projectKey": "p2"}, prio=5, target="drive"),
        rule(5, {"folderIds": [fid]}, {}, prio=1, enabled=False, target="drive"),
    ]
    got = drive_rules_for_account(rules, "me@gmail.com")
    assert [t.rule_id for t in got] == [4, 2]
    assert got[0].file_ids == [doc] and got[0].project_key == "p2"
    assert got[1].folder_ids == [fid] and got[1].maestro_issue_id == 42


def test_drive_job_handlers_registered():
    assert {"embed_message", "extract_attachment", "embed_content", "drive_pull", "index_drive_file"} <= set(jobs.HANDLERS.keys())
