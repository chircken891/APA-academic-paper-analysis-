"""Exercise frozen 3.0 pause replies against a local OpenCode V2 host and APA CLI."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time

sys.dont_write_bytecode = True
from host_pipeline import probe, setup_project


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def run_tool(host, session, tag, tool, args):
    response = host.run(session, tag, "执行隔离夹具中已登记的操作。", tool, args, wait_seconds=120)
    result = probe.find_tool(response, tool)
    if result.get("status") != "completed":
        raise RuntimeError(f"{tag}: {compact(result)}")
    return result


def result_data(tool):
    return json.loads(tool["content"][0]["text"])


def save_json(path, data):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def installed_event_observer(project):
    """Record only identifiers and sequence values from the public event stream."""
    source = project / ".opencode" / "plugins" / "apa-pause-observer.ts"
    source.write_text("""
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
export default { id: "apa-pause-test-event-observer", async setup(ctx) {
  const abort = new AbortController();
  const events = ctx.event.subscribe({ signal: abort.signal, types: [
    "session.inbox.enqueued", "session.inbox.delivered", "session.tool.success"
  ] });
  const task = (async () => {
    for await (const { data, durable, type } of events) {
      const row = { type, durable, sessionID: data.sessionID, inboxID: data.inboxID,
        inboxType: data.item?.type, textIsContinue: data.item?.payload?.text?.trim() === "继续",
        toolID: data.id, executed: data.executed, pauseNotice: data.metadata?.apaPauseNotice };
      await appendFile(join(ctx.location.project.directory, "apa-pause-observed.jsonl"), JSON.stringify(row) + "\\n");
    }
  })();
  return async () => { abort.abort(); await task; };
} };
""", encoding="utf-8")


def observed_events(project, predicate):
    path = project / "apa-pause-observed.jsonl"
    rows = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    return [row for line in rows if line.endswith("}") and predicate(row := json.loads(line))]


def seed_parser_output(project, session, activation, source):
    run_id = "apa-oc-" + sha(compact([session, activation]).encode())[:24]
    run_root = project / "runs" / run_id
    parser_root = project / "parsed" / run_id
    parser_job = project / ".tmp" / "opencode-apa-prepare" / run_id
    output = parser_root / "paper" / "content_list.json"
    save_json(output, [{"type": "text", "text": "Synthetic preparation output for the pause test."}])
    save_json(parser_job / "request.json", {
        "activation": compact([session, activation, [str(source)]]), "runRoot": str(run_root),
        "parseRoot": str(parser_root), "sources": [{"id": "paper", "path": str(source),
            "sha256": "sha256:" + sha(source.read_bytes()), "byte_length": source.stat().st_size}],
    })
    save_json(parser_job / "result.json", {
        "status": "complete", "language": "en", "artifacts": [
            {"sourceID": "paper", "path": "paper/content_list.json", "sha256": "sha256:" + sha(output.read_bytes())},
        ],
    })
    return run_root


def inspect(project, run_root):
    cli = project / "scripts" / "v3" / "reading-session-cli.mjs"
    result = subprocess.run(
        [shutil.which("node"), str(cli), "inspect-pause", "--run-root", str(run_root)],
        cwd=project, capture_output=True, check=True, encoding="utf-8", timeout=90,
    )
    return json.loads(result.stdout)


def checkpoints(run_root, pause_id):
    paths = sorted((run_root / "control").glob("session-state-*.json"),
                   key=lambda path: int(path.stem.split("-")[-1]))
    readings = []
    for path in paths:
        data = json.loads(path.read_text(encoding="utf-8"))
        reply = next((row["reply"] for row in data["compaction_pauses"]
                      if row["pause_id"] == pause_id and row.get("reply")), None)
        if reply:
            readings.append({"checkpoint": path.name, "reply": reply})
    return readings


def wait_for_reply(run_root, pause_id, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = checkpoints(run_root, pause_id)
        if rows:
            return rows
        time.sleep(0.25)
    raise AssertionError(f"APA did not persist the reply for pause {pause_id}")


def show_pause(host, session, label, tool="apa_status", args=None):
    state = run_tool(host, session, label, tool, args or {})
    data = result_data(state)
    pause = data.get("pause") or data
    assert pause.get("boundary_id") == "evidence-accepted", data
    assert state["metadata"]["apaPauseNotice"]["pauseID"] == pause["pause_id"], state
    return pause


def initialize(host, session, source, label):
    old = host.prompt(session, "继续", resume=False)
    activation = host.prompt(session, f'用 APA 分析 "{source}"', resume=False)
    run_root = seed_parser_output(host.project, session, activation["id"], source)
    host.prompt(session, "授权阅读 8 次任务，总调用 14 次", resume=False)
    action = result_data(run_tool(host, session, label + "-create", "apa_step", {"operation": "create"}))
    assert action.get("role") == "evidence", action
    native = run_tool(host, session, label + "-native", action["host_action"], action["arguments"])
    child = native["metadata"]["sessionID"]
    assert host.api(child)["data"]["parentID"] == session
    output = run_root / "native" / "evidence.draft.json"
    locator = {"source_id": "paper", "locator": {"kind": "pdf-page", "page": 1}}
    evidence = {"role": "evidence", "source_abstract": {"status": "not_separate",
                "reason": "Synthetic page with no abstract heading.", "source": locator},
                "result_modules": [{"id": "group-totals", "title": "Group totals", "sources": [locator]}]}
    result = run_tool(host, child, label + "-role-write", "apa_reading_role", {
        "operation": "write-output", "path": str(output), "content": compact(evidence),
    })
    assert result_data(result).get("status") == "written", result
    checked = run_tool(host, child, label + "-role-check", "apa_reading_role", {
        "operation": "check-output", "path": str(output),
    })
    assert result_data(checked).get("status") == "ready-for-collection", checked
    collected = result_data(run_tool(host, session, label + "-collect", "apa_reading_role", {"operation": "collect"}))
    print(label, "collected", compact(collected), flush=True)
    # This ordinary reply occurs after binding but before the actual reminder.
    stale = host.prompt(session, "继续", resume=False)
    pause = show_pause(host, session, label + "-show", "apa_step", {"operation": "next"})
    assert inspect(host.project, run_root)["pause"]["pause_id"] == pause["pause_id"]
    return run_root, pause, {"old": old["id"], "stale": stale["id"], "child": child, "dispatch": action["action_id"]}


def report_pause(host, report):
    project = host.project
    paper_a = host.source
    paper_b = host.clippings / "另一篇 夹具.pdf"
    paper_b.write_bytes(probe.make_pdf() + b"\n% synthetic second source\n")
    sessions = [host.session(), host.session()]
    labels = ("paper-a", "paper-b")
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(initialize, host, session, source, label)
                   for session, source, label in zip(sessions, (paper_a, paper_b), labels)]
        (run_a, pause_a, before_a), (run_b, pause_b, before_b) = [future.result() for future in results]
    report["cases"]["two_distinct_notices"] = [pause_a, pause_b]
    assert pause_a["pause_id"] != pause_b["pause_id"]
    assert pause_a["run_id"] != pause_b["run_id"]
    report["cases"]["before_reminder_user_messages"] = [before_a, before_b]
    report["cases"]["restart_version"] = restart(host)
    for session, run_root, before in zip(sessions, (run_a, run_b), (pause_a, pause_b)):
        retained = inspect(project, run_root)["pause"]
        assert retained["pause_id"] == before["pause_id"] and retained["host_session_id"] == session, retained

    session_a, session_b = sessions
    synthetic = host.api(session_a, "/synthetic", {"text": "继续", "resume": False})["data"]
    background = [entry["id"] for entry in host.api(session_a, "/message")["data"]
                  if "<background-result" in probe.encode(entry)]
    outsider = host.session()
    cross = host.prompt(outsider, "继续", resume=False)
    for session, label, expected in zip(sessions, labels, (pause_a, pause_b)):
        assert show_pause(host, session, label + "-negative-check")["pause_id"] == expected["pause_id"]
    assert synthetic["type"] == "synthetic" and cross["type"] == "user"
    assert not checkpoints(run_a, pause_a["pause_id"]) and not checkpoints(run_b, pause_b["pause_id"])
    report["cases"]["negative_replies"] = {"synthetic": synthetic["id"], "other_session": cross["id"],
                                           "native_background_message_ids": background, "unchanged": True}

    def confirm(session, run_root, pause, label):
        ordinary = host.prompt(session, "继续")
        assert ordinary["type"] == "user"
        assert ordinary["id"] != synthetic["id"]
        rows = wait_for_reply(run_root, pause["pause_id"])
        assert rows and all(row["reply"]["message_ref"] == ordinary["id"]
                            and row["reply"]["host_session_id"] == session for row in rows), rows
        assert len({compact(row["reply"]) for row in rows}) == 1, rows
        status = result_data(run_tool(host, session, label + "-budget", "apa_status", {}))
        assert status["pause"] is None, status
        assert status["summary"]["budget"]["total_used"] == 2, status
        duplicate = host.prompt(session, "继续")
        assert duplicate["type"] == "user" and duplicate["id"] != ordinary["id"]
        repeated = result_data(run_tool(host, session, label + "-repeat", "apa_step", {"operation": "next"}))
        assert checkpoints(run_root, pause["pause_id"]) == rows, repeated
        events = observed_events(project, lambda event: event.get("sessionID") == session and (
            event.get("pauseNotice", {}).get("pauseID") == pause["pause_id"]
            or event.get("inboxID") in {ordinary["id"], duplicate["id"]}
        ))
        reminder = next(row for row in events if "pauseNotice" in row)
        admitted = next(row for row in events if row.get("inboxID") == ordinary["id"]
                        and row["type"] == "session.inbox.enqueued")
        delivered = next(row for row in events if row.get("inboxID") == ordinary["id"]
                         and row["type"] == "session.inbox.delivered")
        assert reminder["durable"]["seq"] < admitted["durable"]["seq"] < delivered["durable"]["seq"], events
        assert admitted["inboxType"] == "user" and admitted["textIsContinue"], admitted
        native_calls = [part for part in probe.tool_parts(host.api(session, "/message")["data"])
                        if part["tool"] == "subagent" and part["state"]["status"] == "completed"]
        assert len(native_calls) == 1, native_calls
        return {"accepted": ordinary["id"], "duplicate": duplicate["id"], "checkpoints": rows,
                "events": events, "native_dispatch_count": len(native_calls), "next": repeated}

    report["cases"]["paper_a_consumed"] = confirm(session_a, run_a, pause_a, labels[0])
    still_paused = inspect(project, run_b)["pause"]
    assert still_paused["pause_id"] == pause_b["pause_id"]
    assert not checkpoints(run_b, pause_b["pause_id"])
    report["cases"]["paper_b_unchanged_after_paper_a"] = still_paused
    report["cases"]["paper_b_consumed"] = confirm(session_b, run_b, pause_b, labels[1])


def restart(host):
    host.stop()
    return host.start()


def remove_fixture(root):
    resolved = root.resolve()
    if resolved.parent != Path(tempfile.gettempdir()).resolve() or not resolved.name.startswith("apa-opencode-pause-"):
        raise ValueError(f"cannot remove fixture outside its generated system temp directory: {root}")

    def remove_read_only(operation, name, error):
        path = Path(name)
        if not isinstance(error, PermissionError) or path.is_symlink() or not path.resolve().is_relative_to(resolved):
            raise error
        os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
        operation(path)

    shutil.rmtree(resolved, onexc=remove_read_only)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("host", "checkout", "runtime", "report"):
        parser.add_argument("--" + name, required=True, type=Path)
    args = parser.parse_args()
    parent = Path(tempfile.mkdtemp(prefix="apa-opencode-pause-")).resolve()
    package = Path(__file__).resolve().parents[1]
    shutil.copytree(package, parent / "plugin", ignore=shutil.ignore_patterns("__pycache__"))
    provider = probe.Provider()
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    host = probe.Host(args.host.resolve(), Path(shutil.which("node")), parent, provider)
    host.config.pop("mcp")
    host.save_config()
    setup_project(host, args.checkout.resolve(), args.runtime.resolve())
    # This probe exercises the original four boundaries on a dedicated disposable project.
    # The current two-boundary workflow is covered by test/bilingual.test.mjs.
    configured = host.project / "scripts/v3/configured-reading.mjs"
    marker = b"compactionPolicy: COMPACTION_POLICY,"
    template = configured.read_bytes()
    assert template.count(marker) == 1
    configured.write_bytes(template.replace(marker, b"compactionPolicy: 'boundary-reminders-3.0',"))
    installed_event_observer(host.project)
    report = {
        "fixture": "Frozen boundary-reminders-3.0, synthetic prepared parser output and minimally structured native Evidence role output. The OpenCode API, provider/tool execution, role handle, plugin, CLI and durable pause checkpoints are live.",
        "package_sha256": probe.fingerprint(parent / "plugin")["sha256"], "cases": {},
    }
    try:
        report["host_version"] = host.start()
        warm = host.session()
        run_tool(host, warm, "pause-warmup", "read", {"path": str(host.plain)})
        report_pause(host, report)
        report["status"] = "pass"
    except (AssertionError, KeyError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        report.update(status="fail", error=str(error))
    finally:
        host.stop()
        provider.shutdown()
        provider.server_close()
        if report["status"] == "pass":
            try:
                remove_fixture(parent)
                report["fixture_cleanup"] = "removed"
            except (OSError, ValueError) as error:
                report["fixture_cleanup"] = "retained"
                report["fixture_cleanup_error"] = str(error)
        args.report.parent.mkdir(parents=True, exist_ok=True)
        save_json(args.report, probe.sanitize(report, parent))
    print(report["status"], report.get("error", ""), parent, flush=True)
    return report["status"] != "pass"


if __name__ == "__main__":
    sys.exit(main())
