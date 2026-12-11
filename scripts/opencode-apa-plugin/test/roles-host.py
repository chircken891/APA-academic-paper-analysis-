"""Exercise original-handle reconciliation and same-agent isolation in an actual V2 host."""
import argparse
from io import BytesIO
import json
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "compat"))
import probe


class HeldProviderHandler(probe.ProviderHandler):
    def do_POST(self):
        # Hold the two native children at their first model request. The main
        # conversation can launch its second action while the first child runs.
        payload = self.rfile.read(int(self.headers["Content-Length"]))
        body = json.loads(payload)
        tools = {row.get("function", {}).get("name") for row in body.get("tools", [])}
        users = probe.encode([row.get("content") for row in body.get("messages", []) if row.get("role") == "user"])
        if "apa_reading_role" in tools and "You are a subagent spawned by another session." in users and not probe.TAG.search(users):
            with self.server.lock:
                for role in ("evidence", "methods"):
                    if role + " 中文.txt" in users:
                        self.server.held.add(role)
            self.server.release_children.wait(35)
        original = self.rfile
        try:
            self.rfile = BytesIO(payload)
            super().do_POST()
        finally:
            self.rfile = original


def native_read(host, session, tag, path):
    return probe.find_tool(host.run(session, tag, "执行作用域夹具。", "read", {"path": str(path)}), "read")

def role_operation(host, child, tag, operation, **args):
    result = probe.find_tool(host.run(child, tag, "检查已登记的角色材料。", "apa_reading_role",
        {"operation": operation, **args}), "apa_reading_role")
    if result.get("status") != "completed":
        raise RuntimeError(f"{tag}: {probe.encode(result)}")
    return json.loads(result["content"][0]["text"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    package = Path(__file__).resolve().parents[1]
    base = Path(tempfile.mkdtemp(prefix="apa-opencode-roles-")).resolve()
    shutil.copytree(package, base / "plugin", ignore=shutil.ignore_patterns("__pycache__"))
    plugin = base / "plugin"
    (plugin / "bridge.mjs").rename(plugin / "bridge-original.mjs")
    (plugin / "bridge.mjs").write_text(
        'export * from "./bridge-original.mjs"\n'
        'export { createBridge } from "./test/roles-host-bridge.mjs"\n', encoding="utf-8")
    shutil.copyfile(package / "test/roles-host-entry.ts", base / "plugin/index.ts")
    server = probe.Provider()
    server.RequestHandlerClass = HeldProviderHandler
    server.held = set()
    server.release_children = threading.Event()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    host = probe.Host(args.host.resolve(), Path(shutil.which("node")), base, server)
    project = host.project
    gate = project / "fixture-admission.txt"
    ledger = project / "fixture-ledger.jsonl"
    gate.write_text("interrupt", encoding="utf-8")
    tasks = ("evidence", "methods")
    artifacts = {}
    docs = project / "fixture-code/docs/apa-v3"
    docs.mkdir(parents=True)
    contract = docs / "current-contracts.md"
    contract.write_text("FROZEN-ROLE-CONTRACT", encoding="utf-8")
    for task in tasks:
        native = project / "role-run/native" / (task + " 中文.json")
        instruction = project / "role-run/instructions" / (task + " 中文.txt")
        instruction.parent.mkdir(parents=True, exist_ok=True)
        materials = {"context": "范围内的材料" * 5000} if task == "methods" else {}
        instruction.write_text("ACTUAL-ROLE-" + task + "\n\n" + json.dumps(materials, ensure_ascii=False), encoding="utf-8")
        artifacts[task] = (instruction, native)
    hashes = probe.fingerprint(package)
    loaded = probe.fingerprint(base / "plugin")
    report = {"source_package_sha256": hashes["sha256"], "loaded_fixture_sha256": loaded["sha256"],
        "fixture_scope": "APA assignment and event consumer substituted; shipped session and role hooks, native host storage, native child launch and tool receipts exercised", "cases": {}}
    try:
        report["host_version"] = host.start()
        sid = host.session()
        host.activate(sid)
        children = {}
        for task in tasks:
            response = host.run(sid, "next-" + task, "继续已批准的任务夹具。", "apa_step", {"operation": "next"})
            action_state = probe.find_tool(response, "apa_step")
            if action_state.get("status") != "completed":
                raise RuntimeError("action: " + probe.encode(action_state))
            action = json.loads(action_state["content"][0]["text"])
            native = probe.find_tool(host.run(sid, "launch-" + task, "派发冻结任务。", "subagent", action["arguments"]), "subagent")
            if native.get("status") != "completed":
                raise RuntimeError("subagent: " + probe.encode(native))
            child_id = native["metadata"]["sessionID"]
            session = host.api(child_id)["data"]
            assert session["parentID"] == sid and session["agent"] == "general"
            children[task] = {"session": child_id, "receipt": native}
        assert len({row["session"] for row in children.values()}) == 2
        until = time.monotonic() + 10
        while time.monotonic() < until and len(server.held) != 2:
            time.sleep(.1)
        assert server.held == set(tasks), "both native children must be running before release"
        report["cases"]["parallel_same_agent"] = {"status": "pass", "simultaneously_in_model_request": sorted(server.held), "host_agent": "general"}
        server.release_children.set()
        assert not ledger.exists()
        interrupted = (project / "fixture-fault.log").read_text(encoding="utf-8").splitlines()
        assert len(interrupted) >= 2
        report["cases"]["interruption_before_apa"] = {"status": "pass", "child_handles": [row["session"] for row in children.values()],
            "ledger_rows": 0, "blocked_raw_journal_writes": len(interrupted)}
        host.stop()
        gate.write_text("accept", encoding="utf-8")
        assert host.start() == report["host_version"]
        for task, other in (tasks, tasks[::-1]):
            child = children[task]["session"]
            instruction, native = artifacts[task]
            wrong_instruction, wrong_native = artifacts[other]
            scope = role_operation(host, child, "describe-" + task, "describe-assignment")
            assert Path(scope["instruction_path"]) == instruction and Path(scope["output_path"]) == native
            assert contract in [Path(ref) for ref in scope["reference_documents"]]
            contract_read = native_read(host, child, "contract-" + task, contract)
            assert "FROZEN-ROLE-CONTRACT" in probe.encode(contract_read)
            if task == "methods":
                first = role_operation(host, child, "long-start", "read-assignment", offset=3)
                assert first["next"] == 3 and first["next_column"] > 1
                second = role_operation(host, child, "long-continue", "read-assignment",
                    offset=first["next"], column=first["next_column"])
                original = instruction.read_text(encoding="utf-8").splitlines()[2]
                assert original.startswith(first["text"] + second["text"]) and second["text"]
            wrong_read = native_read(host, child, "wrong-read-" + task, wrong_instruction)
            wrong_write = probe.find_tool(host.run(child, "wrong-write-" + task, "拒绝相邻输出。", "write",
                {"path": str(wrong_native), "content": '{"owner":"wrong"}'}), "write")
            own_read = native_read(host, child, "read-" + task, instruction)
            own_write = probe.find_tool(host.run(child, "write-" + task, "写入已登记输出。", "write",
                {"path": str(native), "content": json.dumps({"owner": task})}), "write")
            report["cases"][task] = {"described_paths": True, "contract_read": contract_read,
                "wrong_read": wrong_read, "wrong_write": wrong_write, "own_read": own_read, "own_write": own_write}
            assert wrong_read.get("status") == "error" and wrong_write.get("status") == "error"
            assert "ACTUAL-ROLE-" + task in probe.encode(own_read)
            assert own_write.get("status") == "completed" and json.loads(native.read_text(encoding="utf-8")) == {"owner": task}
        collect = lambda tag: probe.find_tool(host.run(sid, tag, "恢复原来的任务回执。", "apa_reading_role", {"operation": "collect"}), "apa_reading_role")
        report["cases"]["collect"] = collect("collect")
        report["cases"]["collect_again"] = collect("collect-again")
        observed = [json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines()]
        report["ledger"] = observed
        history = host.api(sid, "/message?limit=200")
        assert len(history["data"]) < 200, "fixture history exceeded the requested message window"
        recovered_calls = [part for part in probe.tool_parts(history["data"]) if part["tool"] == "subagent"]
        report["actual_native_dispatch_count"] = len(recovered_calls)
        assert len(recovered_calls) == 2
        for task, child in children.items():
            matching = [row for row in observed if row["event"]["action_id"] == "fixture-" + task]
            assert [row["event"]["kind"] for row in matching] == ["host_observation", "result"]
            assert all(row["event"]["observation"]["agent_id"] == child["session"] for row in matching)
            assert all(row["raw"] == child["receipt"]["content"][0]["text"] for row in matching)
        report["status"] = "pass"
    except Exception as error:
        report.update(status="fail", error=str(error), fixture_root=str(base))
        print(type(error).__name__, repr(error), flush=True)
    finally:
        server.release_children.set()
        host.stop()
        server.shutdown()
        server.server_close()
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(report["status"], base, flush=True)
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
