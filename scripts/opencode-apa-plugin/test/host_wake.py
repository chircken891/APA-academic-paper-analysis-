"""Observe APA parsing and wake-up on an isolated OpenCode V2 backend."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

sys.dont_write_bytecode = True
from host_pipeline import setup_project, probe


FIXTURE_PARSER = """
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export async function runMineru({vaultRoot, sourcePath, outputPath}) {
  const name = basename(sourcePath, '.pdf');
  const control = join(vaultRoot, 'fixture-control');
  await writeFile(join(control, name + '.started'), String(Date.now()), {flag:'wx'});
  for (let i = 0; ; i++) {
    try { await readFile(join(control, name + '.release')); break; }
    catch (error) { if (error.code !== 'ENOENT' || i >= 600) throw error; }
    await delay(200);
  }
  if (name.includes('fail')) throw Object.assign(new Error('Fixture parse failure'), {code: 'FIXTURE_PARSE_FAILED'});
  const text = 'We measured the samples and compared these observations with the control group. This fixture reports the observed group totals from the test.';
  const content = [{type:'text',text,page_idx:0}];
  if (name.endsWith('main')) content.push({type:'image',img_path:'images/panel.png',image_caption:['Figure A'],page_idx:0});
  await mkdir(join(outputPath,'images'), {recursive:true});
  await writeFile(join(outputPath,'content_list.json'), JSON.stringify(content));
  await writeFile(join(outputPath,'middle_json.json'), JSON.stringify({pdf_info:[]}));
  if (name.endsWith('main')) await writeFile(join(outputPath,'images/panel.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+AqioAAAAASUVORK5CYII=', 'base64'));
  return '0.0.1';
}
"""


def fixture_parser(root, runtime, installed_python):
    runtime.mkdir()
    (runtime / "config.yaml").write_text("fixture\n", encoding="utf-8")
    profile = root / "config/apa.local.json"
    config = json.loads(profile.read_text("utf-8"))
    # The parser output is controlled. Source previews and the host's real
    # reading preflight still use the installed read-only PDF libraries.
    config["parser"]["python"] = str(installed_python)
    profile.write_text(json.dumps(config), encoding="utf-8")
    (root / "fixture-control").mkdir()
    target = root / "scripts/lib/mineru-runtime.mjs"
    code = target.read_text("utf-8").replace(
        "export async function checkMineruRuntime(", "async function checkInstalledMineruRuntime(", 1)
    target.write_text(code + """
export async function checkMineruRuntime() {
  return {ok:true, version:'0.0.1', configVersion:'fixture-runtime'};
}
""", encoding="utf-8")
    target = root / "scripts/lib/mineru-runner.mjs"
    code = target.read_text("utf-8").replace(
        "export async function runMineru(", "async function runInstalledMineru(", 1)
    target.write_text(code + "\nexport { runMineru } from './host-fixture-mineru.mjs';\n", encoding="utf-8")
    (target.parent / "host-fixture-mineru.mjs").write_text(FIXTURE_PARSER, encoding="utf-8")


def wait_for(predicate, seconds, description):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        result = predicate()
        if result:
            return result
        time.sleep(.2)
    raise RuntimeError(f"Timed out waiting for {description}")


def tool_results(messages, name="apa_step"):
    actions = []
    for part in probe.tool_parts(messages):
        if part["tool"] != name:
            continue
        tool = part["state"]
        item = {"message_id": part["message_id"], "tool": name, "input": tool.get("input"),
                "status": tool.get("status"), "time": tool.get("time")}
        if tool.get("status") == "completed":
            item["output"] = json.loads(tool["content"][0]["text"])
        if tool.get("error"):
            item["error"] = tool["error"]
        actions.append(item)
    return actions


def json_content(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def tool_payloads(value):
    decoded = json_content(value)
    if isinstance(decoded, list):
        for item in decoded:
            yield from tool_payloads(item)
    elif isinstance(decoded, dict):
        if "text" in decoded and decoded.get("type") in {"text", "output_text"}:
            yield from tool_payloads(decoded["text"])
        elif isinstance(decoded.get("content"), (str, list)):
            yield from tool_payloads(decoded["content"])
        else:
            yield decoded


WAKE = re.compile(r"^APA 解析完成事件 ([^。\s]+)。")


def route_wake_model(provider):
    def plan(body, original_tag):
        messages = body.get("messages", [])
        wake_rows = [(i, WAKE.search(row.get("content"))) for i, row in enumerate(messages)
                     if row.get("role") == "user" and isinstance(row.get("content"), str)]
        wake_rows = [(i, match[1]) for i, match in wake_rows if match]
        if not wake_rows:
            return original_tag
        index, event = wake_rows[-1]
        tag = "wake-" + event
        actions = [result for row in messages[index + 1:] if row.get("role") == "tool"
                   for result in tool_payloads(row.get("content"))]
        with provider.lock:
            if tag not in provider.replied:
                provider.plans[tag] = ("apa_step", {"operation": "resume"})
                return tag
            if not actions:
                return tag
            answer = actions[-1]
            if answer.get("action") == "dispatch" and "arguments" in answer and answer.get("host_action") == "subagent":
                provider.plans[tag + "-dispatch"] = ("subagent", answer["arguments"])
                return tag + "-dispatch"
            if answer.get("action") == "provide-input" and answer.get("kind") == "reading_preflight":
                provider.plans[tag + "-preflight"] = ("apa_step", {"operation": "preflight"})
                return tag + "-preflight"
            if (tag + "-preflight" in provider.replied and (answer.get("status") == "ready" or
                    answer.get("action") == "advance")):
                provider.plans[tag + "-next"] = ("apa_step", {"operation": "next"})
                return tag + "-next"
        return tag
    provider.plan_request = plan


def model_receipts(provider, first_index):
    return [{"case": row["case"], "observed_ms": row.get("observed_ms"), "tool_names": [tool.get("function", {}).get("name")
             for tool in row["body"].get("tools", [])],
             "tool_outputs": [payload for message in row["body"].get("messages", []) if message.get("role") == "tool"
                              for payload in tool_payloads(message.get("content"))][-3:]}
            for row in provider.requests[first_index:]]


def session_rows(backend):
    return backend.request("/api/session")["data"]


def independent_sessions(backend, origin):
    return [row for row in session_rows(backend) if row["id"] != origin and not row.get("parentID")]


def member_owners(root):
    return [record for record in read_matching(root, ".tmp/opencode-apa-plugin/*/members/*.json")
            if record["value"].get("schema_version") == "opencode-apa-batch-owner-1.0"
            and Path(record["path"]).stem == record["value"]["run_id"]]


def read_matching(root, pattern):
    records = []
    for path in sorted(root.glob(pattern)):
        try:
            fields = json.loads(path.read_text("utf-8"))
        except (FileNotFoundError, ValueError):
            continue
        records.append({"path": str(path), "written_ms": path.stat().st_mtime_ns // 1_000_000, "value": fields})
    return records


def begin(backend, report, source_text, batched):
    sid = backend.session()
    report["origin"] = sid
    accepted = backend.prompt(sid, source_text, resume=False, skills=[{"id": probe.SKILL_ID}])
    report["activation"] = {"id": accepted["id"], "time": accepted.get("time"), "metadata": probe.metadata(accepted)}
    budget = backend.prompt(sid, "授权" + ("每篇" if batched else "") + "阅读 8 次任务，总调用 14 次", resume=False)
    report["authorization_message"] = budget["id"]
    started = backend.run(sid, "start-parse", "执行已有授权的解析。等待期间结束本次回复。", "apa_step",
                          {"operation": "batch-prepare" if batched else "prepare"}, wait_seconds=180)
    report["start"] = tool_results(started["messages"])
    if not report["start"] or report["start"][-1]["status"] != "completed":
        raise RuntimeError(f"Initial tool did not finish: {report['start']}")
    start = report["start"][-1]["output"]
    report["start_status"] = start.get("status")
    if start.get("status") not in {"await-parse", "queued", "parsing", "parse-running", "pending", "prepared", "preparing"}:
        raise RuntimeError(f"Parse did not start: {start}")
    session = backend.api(sid)["data"]
    report["origin_idle"] = session["time"]["idle"]
    if session["time"]["idle"] < session["time"].get("busy", 0):
        raise RuntimeError("Original session did not return idle")
    return sid, len(backend.provider.requests)


def release(backend, source):
    control = backend.project / "fixture-control"
    detail = control / (source.stem + ".release")
    detail.touch(exist_ok=False)


def observed_wake(backend, sid, report, timeout):
    def read_session():
        rows = backend.api(sid, "/message")["data"]
        events = [row for row in rows if row.get("type") == "synthetic" and WAKE.search(row.get("text") or "")]
        return (rows, events) if events else None
    messages, events = wait_for(read_session, timeout, "actual synthetic message admission")
    if len(events) != 1:
        raise RuntimeError(f"Expected one origin wake, got {len(events)}")
    event = events[0]
    event_id = WAKE.search(event["text"])[1]
    event_at = event["time"]["created"]
    report["wake"] = {"event_id": event_id, "message_id": event["id"], "target_session_id": sid, "received_ms": event_at}
    report["user_message_ids_after_result"] = [row["id"] for row in messages if row.get("type") == "user"
                                                and row["time"]["created"] >= event_at]
    if report["user_message_ids_after_result"]:
        raise RuntimeError("Observed a user message after parse completion")
    def advanced():
        report["wake_ledger"] = [
            row for pattern in ("runs/*/control/intake-event-*.json", ".runtime/apa-reading-batches/*.json.event-*.json")
            for row in read_matching(backend.project, pattern) if event_id in row["path"]]
        return any(row["path"].endswith(".advanced.json") for row in report["wake_ledger"])
    wait_for(advanced, timeout, "actual APA advance receipt")
    summary = backend.api(sid, "/message")["data"]
    report["origin_actions"] = tool_results(summary)
    return event_at


def standard_case(backend, package, report, baseline, real_parser, timeout, interruption=None):
    sample = subprocess.check_output([shutil.which("node"), str(package / "test/synthetic-pdf.mjs")])
    main = backend.clippings / "单篇 01-main.pdf"
    supplement = backend.clippings / "单篇 01-supplement.pdf"
    main.write_bytes(sample)
    supplement.write_bytes(sample.replace(b"The blue group", b"The test group", 1))
    control = backend.project / "fixture-control"
    sid, before_requests = begin(backend, report, f'主文 "{main}"\n附件 "{supplement}"', False)
    results_pattern = ".tmp/opencode-apa-prepare/*/result.json" if baseline else "runs/*/control/preparse/*/result.json"
    if list(backend.project.glob(results_pattern)):
        raise RuntimeError("Parse result arrived before the original session was observed idle")
    busy_release = None
    if interruption == "cancel":
        approval = backend.prompt(sid, "取消本篇 APA 阅读", resume=False)
        reply = backend.run(sid, "cancel-in-flight", "按本次取消授权终止。", "apa_step", {"operation": "cancel"})
        report["cancel"] = {"approval": approval["id"], "actions": tool_results(reply["messages"])}
        if not report["cancel"]["actions"] or report["cancel"]["actions"][-1]["status"] != "completed":
            raise RuntimeError("Cancellation command did not complete")
        before_requests = len(backend.provider.requests)
    elif interruption == "restart":
        backend.stop()
        report["host_stopped_ms"] = time.time_ns() // 1_000_000
    elif interruption == "busy":
        busy_started, busy_release = threading.Event(), threading.Event()
        original_model_plan = backend.provider.plan_request

        def hold_other_turn(body, tag):
            if tag == "busy-window" and not any(WAKE.search(row.get("content"))
                    for row in body.get("messages", []) if isinstance(row.get("content"), str)):
                busy_started.set()
                busy_release.wait(60)
            return original_model_plan(body, tag)

        backend.provider.plan_request = hold_other_turn
        competing = backend.prompt(sid, "处理本地夹具的并发回复。\n[PROBE:busy-window]")
        if not busy_started.wait(30):
            raise RuntimeError("Competing turn never reached the mock model")
        busy = backend.api(sid)["data"]["time"]["busy"]
        if busy <= report["origin_idle"]:
            raise RuntimeError("Original session did not re-enter a busy state")
        report["competing_turn"] = {"message_id": competing["id"], "busy_ms": busy}
    if not real_parser:
        wait_for(lambda: (control / (main.stem + ".started")).exists(), 20, "main parser start")
        release(backend, main)
        wait_for(lambda: (control / (supplement.stem + ".started")).exists(), 20, "supplement parser start")
        before_final = len(backend.provider.requests)
        report["waiting_model_requests"] = before_final - before_requests
        if list(backend.project.glob(results_pattern)) or before_final != before_requests:
            raise RuntimeError("Parse result or model request arrived with a required supplement held")
        release(backend, supplement)
    result_path = wait_for(lambda: next(iter(backend.project.glob(results_pattern)), None), timeout, "original parse result")
    result = json.loads(result_path.read_text("utf-8"))
    report["result"] = {"path": str(result_path), "written_ms": result_path.stat().st_mtime_ns // 1_000_000,
                        "value": result}
    if busy_release:
        report["competing_turn"]["idle_before_release"] = backend.api(sid)["data"]["time"]["idle"]
        if report["competing_turn"]["idle_before_release"] >= report["competing_turn"]["busy_ms"]:
            raise RuntimeError("Competing turn ended before the parse result")
        busy_release.set()
    report["parser_receipts"] = [str(path) for path in sorted(result_path.parent.glob("*receipt.json"))]
    report["parser_process_log"] = str(result_path.parent / "process.log") if (result_path.parent / "process.log").exists() else None
    report["parser_versions"] = sorted({observed["parser_version"]
                                        for row in read_matching(result_path.parent, "*receipt.json")
                                        for observed in [row["value"].get("body", row["value"]).get("observed", {})]
                                        if "parser_version" in observed})
    report["parser_starts"] = sorted(path.name for path in control.glob("*.started"))
    report["waiting_model_requests"] = sum(1 for request in backend.provider.requests[before_requests:]
                                           if request["observed_ms"] <= report["result"]["written_ms"])
    if report["waiting_model_requests"]:
        raise RuntimeError("Unexpected model request while waiting for required parse material")
    if result.get("body", result).get("status") != "complete":
        raise RuntimeError("Original parse failed")
    if interruption == "cancel":
        time.sleep(5)
        rows = backend.api(sid, "/message")["data"]
        report["late_wake_messages"] = [row for row in rows if row.get("type") == "synthetic"
                                        and WAKE.search(row.get("text") or "")]
        report["cancel_ledger"] = read_matching(backend.project, "runs/*/control/intake-event-*.cancelled.json")
        if report["late_wake_messages"] or not report["cancel_ledger"] or independent_sessions(backend, sid):
            raise RuntimeError("Late result revived a cancelled reading")
        return
    if interruption == "restart":
        report["host_restarted_version"] = backend.start()
        initial_parse_fp = probe.digest(result_path.read_bytes())
        manual = backend.run(sid, "manual-resume", "沿原解析结果恢复已批准的阅读。", "apa_step",
                             {"operation": "resume"}, wait_seconds=70)
        report["manual_resume"] = tool_results(manual["messages"])
        report["wake_ledger"] = read_matching(backend.project, "runs/*/control/intake-event-*.json")
        if (probe.digest(result_path.read_bytes()) != initial_parse_fp or
                len(list(backend.project.glob(results_pattern))) != 1 or
                not any(row["path"].endswith(".advanced.json") for row in report["wake_ledger"]) or
                len(list(backend.project.glob("runs/*/control/science-state.json"))) != 1):
            raise RuntimeError("Manual re-entry did not advance exactly one original run")
        return
    if baseline:
        # Observe without driving the session. A diagnostic user-tool request follows only after this interval.
        time.sleep(6)
        after = backend.api(sid)["data"]
        report["observed_after_parse"] = {"time": after["time"], "model_requests": len(backend.provider.requests) - before_requests}
        report["automatic_resume"] = after["time"]["idle"] > report["origin_idle"]
        if report["automatic_resume"] or report["observed_after_parse"]["model_requests"]:
            raise RuntimeError("Old backend unexpectedly advanced without another input")
        old_next = backend.run(sid, "old-next", "查看原会话下一步骤。", "apa_step", {"operation": "next"})
        report["old_next"] = tool_results(old_next["messages"])
        return
    try:
        event_at = observed_wake(backend, sid, report, timeout)
        if event_at < report["result"]["written_ms"]:
            raise RuntimeError("Original session woke before final parse result")
        def receipt():
            messages = backend.api(sid, "/message")["data"]
            return next(({**part, "message_time": message["time"]}
                         for message in messages for part in probe.tool_parts([message])
                         if part["tool"] == "subagent" and part["state"].get("status") == "completed"), None)
        report["first_science_dispatch"] = wait_for(receipt, timeout, "native science role dispatch receipt")
        handle = report["first_science_dispatch"]["state"]["metadata"]["sessionID"]
        report["native_child"] = backend.api(handle)["data"]
        if report["native_child"].get("parentID") != sid or independent_sessions(backend, sid):
            raise RuntimeError("Single-paper run did not remain in the original session")
        report["original_runs"] = read_matching(backend.project, "runs/*/control/reading-intake.json")
        report["claims"] = read_matching(backend.project, "runs/*/control/intake-claim.json")
        report["science_state"] = [str(path) for path in backend.project.glob("runs/*/control/science-state.json")]
        if len(report["science_state"]) != 1:
            raise RuntimeError("Expected exactly one science controller")
        last_messages = backend.api(sid, "/message")["data"]
        final_wakes = [row for row in last_messages if row.get("type") == "synthetic" and WAKE.search(row.get("text") or "")]
        report["automatic_wake_count"] = len(final_wakes)
        report["native_dispatch_count"] = sum(1 for row in probe.tool_parts(last_messages) if row["tool"] == "subagent")
        if report["automatic_wake_count"] != 1 or report["native_dispatch_count"] != 1:
            raise RuntimeError("Unexpected repeated wake or science dispatch")
    finally:
        report["post_idle_model_requests"] = model_receipts(backend.provider, before_requests)


def batch_case(backend, package, report, papers, failures, timeout, supplements_per_paper):
    root = backend.project
    control = root / "fixture-control"
    sample = subprocess.check_output([shutil.which("node"), str(package / "test/synthetic-pdf.mjs")])
    source_groups = []
    for index in range(1, papers + 1):
        path = backend.clippings / f"case-{index:02d}-{'fail-' if index in failures else ''}main.pdf"
        # Preserve all PDF offsets. Each source has a distinct, explicit identity.
        path.write_bytes(sample.replace(b"Figure A", f"Chart {index:02d}".encode(), 1))
        supplements = []
        for attachment in range(1, supplements_per_paper + 1):
            supplement = backend.clippings / f"case-{index:02d}-supplement-{attachment:02d}.pdf"
            subtitle = f"S{index:02d}-{attachment:03d} ".encode()
            supplement.write_bytes(sample.replace(b"Figure A", subtitle, 1))
            supplements.append(supplement)
        source_groups.append([path, *supplements])
    paragraphs = []
    for index, (main, *supplements) in enumerate(source_groups, 1):
        paragraph = f'第 {index} 篇 主文 "{main}"'
        if supplements:
            paragraph += " 附件 " + " ".join(f'"{path}"' for path in supplements)
        paragraphs.append(paragraph)
    sid, before_requests = begin(backend, report, "\n".join(paragraphs), True)
    result_glob = "runs/*/control/preparse/*/result.json"
    try:
        if list(root.glob(result_glob)):
            raise RuntimeError("A result arrived with every fixture parser held")
        for group in reversed(source_groups[:-2]):
            for path in group:
                release(backend, path)
        final_groups = source_groups[-2:]
        if papers > 2:
            wait_for(lambda: len(list(root.glob(result_glob))) == papers - len(final_groups),
                     timeout, "all except last two result records")
        initial_batch = read_matching(root, ".runtime/apa-reading-batches/*.json")
        startup_prompts = sum(1 for record in initial_batch for member in record["value"].get("papers", [])
                              if member.get("startup_prompt"))
        report["before_final"] = {"results": len(list(root.glob(result_glob))), "startup_prompts": startup_prompts,
                                  "model_requests": len(backend.provider.requests) - before_requests,
                                  "member_sessions": len(independent_sessions(backend, sid)),
                                  "science_controllers": len(list(root.glob("runs/*/control/science-state.json")))}
        if any(report["before_final"][key] for key in
               ("model_requests", "member_sessions", "science_controllers", "startup_prompts")):
            raise RuntimeError("The original session advanced before all batch members finished")
        for group in reversed(final_groups):
            for path in group:
                release(backend, path)
        wait_for(lambda: len(list(root.glob(result_glob))) == papers, timeout, "all batch result records")
        report["results"] = read_matching(root, result_glob)
        statuses = [record["value"].get("body", record["value"]).get("status") for record in report["results"]]
        if statuses.count("parse-failed") != len(failures):
            raise RuntimeError(f"Unexpected result statuses: {statuses}")
        report["last_result_ms"] = max(row["written_ms"] for row in report["results"])
        event_at = observed_wake(backend, sid, report, timeout)
        if event_at < report["last_result_ms"]:
            raise RuntimeError("The origin woke before the final batch result")
        expected = papers - len(failures)
        report["expected_member_sessions"] = expected
        if expected:
            wait_for(lambda: len(independent_sessions(backend, sid)) >= expected, timeout, "success member sessions")
            wait_for(lambda: len(list(root.glob(".tmp/opencode-apa-plugin/*/members/*.json"))) >= expected,
                     timeout, "member dispatch records")
        report["member_sessions"] = independent_sessions(backend, sid)
        report["member_owners"] = member_owners(root)
        if len(report["member_owners"]) < expected:
            def owners():
                selected = member_owners(root)
                return selected if len(selected) >= expected else None
            report["member_owners"] = wait_for(owners, timeout, "success member claims")
        if len(report["member_sessions"]) != expected or len(report["member_owners"]) != expected:
            raise RuntimeError("Duplicate or missing member sessions or claims")
        if any(row["time"]["created"] < report["last_result_ms"] for row in report["member_sessions"]):
            raise RuntimeError("Member sessions began before the final result")
        report["parser_starts"] = sorted(path.name for path in control.glob("*.started"))
        expected_parse_calls = papers + expected * supplements_per_paper
        if len(report["parser_starts"]) != expected_parse_calls or len(list(root.glob(result_glob))) != papers:
            raise RuntimeError("Unexpected repeated parsing")
    finally:
        report["post_idle_model_requests"] = model_receipts(backend.provider, before_requests)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("host", "checkout", "runtime", "report", "scratch"):
        parser.add_argument("--" + key, required=True, type=Path)
    parser.add_argument("--package", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--real-parser", action="store_true")
    parser.add_argument("--timeout", type=int, default=480)
    parser.add_argument("--papers", type=int, default=1)
    parser.add_argument("--failures", default="", help="Comma-separated member numbers to fail in the controlled parser")
    parser.add_argument("--supplements-per-paper", type=int, default=0,
                        help="Number of controlled PDF supplements for each member of a batch")
    parser.add_argument("--interruption", choices=["cancel", "restart", "busy"])
    args = parser.parse_args()
    failures = set(map(int, filter(None, args.failures.split(","))))
    if (args.papers < 1 or (args.papers == 1 and failures)
            or not failures <= set(range(1, args.papers + 1))
            or ((args.real_parser or args.baseline) and args.papers != 1)):
        parser.error("run a single successful paper for baseline and real MinerU probes")
    if args.interruption and (args.papers != 1 or failures or args.real_parser or args.baseline):
        parser.error("interruption probes require one paper with the controlled parser")
    if args.supplements_per_paper < 0 or (args.supplements_per_paper and args.papers == 1):
        parser.error("set a nonnegative supplement count for batch cases only")
    args.scratch.mkdir(parents=True, exist_ok=True)
    base = Path(tempfile.mkdtemp(dir=args.scratch.resolve(), prefix="h-")).resolve()
    package = base / "plugin"
    shutil.copytree(args.package.resolve(), package, ignore=shutil.ignore_patterns("__pycache__"))
    provider = probe.Provider()
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    backend = probe.Host(args.host.resolve(), Path(shutil.which("node")), base, provider)
    report = {"mode": args.interruption or ("baseline" if args.baseline else "automatic"), "fixture_root": str(base),
              "package_sha256": probe.fingerprint(package)["sha256"],
              "parser": "MinerU" if args.real_parser else "controlled fixture", "model": "loopback",
              "papers": args.papers, "failures": sorted(failures), "supplements_per_paper": args.supplements_per_paper}
    try:
        runtime = args.runtime.resolve() if args.real_parser else base / "runtime"
        setup_project(backend, args.checkout.resolve(), runtime)
        if args.real_parser:
            # MinerU's Windows llama-cpp paths use the same short temporary
            # staging directory as the regular local runtime.
            stage = tempfile.gettempdir()
            backend.env.update(TEMP=stage, TMP=stage)
            report["mineru_stage_directory"] = stage
        else:
            installed_python = args.runtime.resolve() / "venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            fixture_parser(backend.project, runtime, installed_python)
        if not args.baseline:
            route_wake_model(provider)
        report["host_version"] = backend.start()
        if args.papers == 1:
            standard_case(backend, package, report, args.baseline, args.real_parser, args.timeout, args.interruption)
        else:
            batch_case(backend, package, report, args.papers, failures, args.timeout, args.supplements_per_paper)
        report["status"] = "pass"
    except Exception as error:
        report.update(status="fail", error=str(error))
    finally:
        backend.stop()
        provider.shutdown()
        provider.server_close()
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(report["status"], report.get("error", ""), base, flush=True)
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
