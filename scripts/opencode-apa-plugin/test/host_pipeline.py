"""Exercise local MinerU and manual recovery through an isolated V2 backend."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "compat"))
import probe


def setup_project(host, checkout, runtime):
    root = host.project
    for name in ("scripts", "Schema", "prompts", "docs/apa-v3", "Templates/apa-v3"):
        shutil.copytree(checkout / name, root / name, ignore=shutil.ignore_patterns(
            "opencode-apa-plugin", "__pycache__"))
    shutil.copyfile(checkout / "package.json", root / "package.json")
    (root / "config").mkdir()
    shutil.copyfile(checkout / "config/opencode-go-models.json", root / "config/opencode-go-models.json")
    # This fixture uses only local installed dependencies. It never installs packages.
    shutil.copytree(checkout / "node_modules", root / "node_modules")
    roles = ("english-writer", "chinese-writer", "translation", "reading-editor", "independent-verifier")
    skills = ("nature-shared", "nature-writing", "nature-polishing", "humanizer", "humanizer-zh", "stss")
    selected = {"schema_version": "apa-local-config-1.0", "models": {"science": {"mode": "follow-main"},
        "roles": {key: {"mode": "follow-main"} for key in roles}},
        "paths": {"runs": "runs", "parse": "parsed", "candidates": "candidates"},
        "parser": {"runtime_home": str(runtime)}, "reading": {"presentation_mode": "reading-editor"},
        "writing_skills": {key: {"enabled": False} for key in skills},
        "host": {"name": "opencode", "dispatch": {"tool": "subagent", "instruction_argument": "prompt",
            "model_argument": None, "effort_argument": None, "task_name_argument": "description",
            "fresh_context": None, "fixed_arguments": {"agent": "general"},
            "result_handle": {"source": "text", "pattern": r"sessionID: (ses_[A-Za-z0-9]+)"}}}}
    (root / "config/apa.local.json").write_text(json.dumps(selected), encoding="utf-8")


def verified_evidence(run, child, action):
    entry = json.loads((run/"control/science-state.json").read_text("utf-8"))["data"]["entries"]["evidence"]
    observed = entry["observation"]
    receipt = entry["receipt"]
    if observed["agent_id"] != child or observed["action_id"] != action:
        raise RuntimeError("APA role receipt identity mismatch")
    if receipt["path"] != "science/evidence.json" or (run/receipt["path"]).read_bytes() != (run/"native/evidence.json").read_bytes():
        raise RuntimeError("APA owned artifact mismatch")
    return {"path":receipt["path"],"child":child,"action":action,"sha256":hashlib.sha256((run/receipt["path"]).read_bytes()).hexdigest(),
            "host_return_sha256":observed["raw_result_sha256"]}


def main():
    args = argparse.ArgumentParser(description=__doc__)
    for key in ("host", "checkout", "runtime", "report"):
        args.add_argument("--" + key, required=True, type=Path)
    args.add_argument("--host-model", action="store_true", help="Exercise the selected native Evidence model with material authorization")
    args.add_argument("--scratch", type=Path, help="parent directory for the isolated project and backend profile")
    opt = args.parse_args()
    if opt.scratch:
        opt.scratch.mkdir(parents=True, exist_ok=True)
    base = Path(tempfile.mkdtemp(prefix="apa-opencode-pipeline-", dir=opt.scratch)).resolve()
    package = Path(__file__).resolve().parents[1]
    shutil.copytree(package, base / "plugin", ignore=shutil.ignore_patterns("__pycache__"))
    server = probe.Provider()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    backend = probe.Host(opt.host.resolve(), Path(shutil.which("node")), base, server)
    # Use the regular local MinerU temporary staging root while keeping the
    # OpenCode profile, project and outputs isolated.
    stage = tempfile.gettempdir()
    backend.env.update(TEMP=stage, TMP=stage)
    backend.config["permissions"].append({"action":"edit","resource":"runs/*","effect":"allow"})
    backend.save_config()
    setup_project(backend, opt.checkout.resolve(), opt.runtime.resolve())
    if opt.host_model:
        profile=backend.project/"config/apa.local.json"
        local=json.loads(profile.read_text("utf-8"))
        local["host"]["dispatch"]["model_argument"]="model"
        local["models"]["overrides"]={"evidence":{"mode":"host-api","provider":"probe","model":"fixture"}}
        profile.write_text(json.dumps(local),encoding="utf-8")
    backend.source.write_bytes(subprocess.check_output([
        shutil.which("node"), str(package / "test" / "synthetic-pdf.mjs")]))
    report = {"fixture_root": str(base), "steps": [], "mineru_stage_directory": stage}
    try:
        report["host_version"] = backend.start()
        warm = backend.session()
        warm_result = backend.run(warm,"warm-up","准备本地测试。","read",{"path":str(backend.plain)})
        report["warmup"] = probe.find_tool(warm_result,"read").get("status")
        sid = backend.session()
        accepted = backend.activate(sid)
        report["activation"] = probe.metadata(accepted)
        budget = backend.prompt(sid, "授权阅读 8 次任务，总调用 14 次", resume=False)
        report["authorization_message"] = budget["id"]
        if opt.host_model:
            grant=backend.prompt(sid,"授权宿主角色 evidence 读取本篇已登记材料",resume=False)
            report["host_model_grant"]=grant["id"]
        def complete_tool(session, response, name):
            state = probe.find_tool(response,name)
            until = time.monotonic()+180
            received = {row["message_id"] for row in response["tools"] if row["tool"]==name}
            while state.get("status") in {"running","pending"} and time.monotonic()<until:
                time.sleep(.5)
                current = probe.tool_parts(backend.api(session,"/message")["data"])
                state = next((row["state"] for row in current if row["message_id"] in received and row["tool"]==name),state)
            return state
        def step(operation, index):
            response = backend.run(sid, "step-"+str(index), "执行当前已授权的操作。", "apa_step",
                                   {"operation":operation}, wait_seconds=180)
            state = complete_tool(sid,response,"apa_step")
            entry = {"operation":operation,"tool":state}
            report["steps"].append(entry)
            print(operation, str(state)[:470], flush=True)
            if state.get("status") != "completed":
                entry["outcome"] = response["outcome"]
                entry["actual_tools"] = response["tools"]
                entry["model_requests"] = [{"case":row["case"],"tools":[t.get("function",{}).get("name") for t in row["body"].get("tools",[])]} for row in response["provider_requests"]]
                entry["session"] = backend.api(sid)["data"]
                raise RuntimeError("controlled tool failed: "+json.dumps(state,ensure_ascii=False))
            return json.loads(state["content"][0]["text"])
        state = step("prepare",0)
        recovered = False
        if state.get("status") in {"await-parse", "queued", "parsing"}:
            backend.stop()
            backend.start()
            # This test deliberately exercises manual recovery from the original persisted result.
            result_path = Path(state["result_path"]) if state.get("result_path") else None
            until = time.monotonic()+480
            while time.monotonic()<until and not (
                    result_path.is_file() if result_path else
                    list(backend.project.glob(".tmp/opencode-apa-prepare/*/result.json"))):
                time.sleep(1)
            state = step("resume" if result_path else "prepare",1)
            recovered = bool(result_path)
        if not recovered and state.get("status")!="ready":
            raise RuntimeError("preparation: "+json.dumps(state,ensure_ascii=False))
        if not recovered:
            state = step("create",2)
        if state.get("action")=="provide-input":
            state = step("preflight",3)
            state = step("next",4)
        if state.get("action")!='dispatch':
            raise RuntimeError("expected dispatch: "+json.dumps(state,ensure_ascii=False))
        if opt.host_model and state["arguments"].get("model")!="probe/fixture":
            raise RuntimeError("native model selector did not match the selected model")
        instruction = Path(state["arguments"]["prompt"])
        output = instruction.parents[1] / "native" / "evidence.json"
        evidence = {"role":"evidence","text":"Figure A, page 1. The blue and grey bars show totals of 2 and 3."}
        checked = "Frozen submission profile: reading-revision-1." in instruction.read_text("utf-8")
        draft = output.with_suffix(".draft.json") if checked else output
        if checked:
            source = {"source_id": "paper", "locator": {"kind": "pdf-page", "page": 1}}
            evidence.update(
                source_abstract={"status": "not_separate", "reason": "This one-page fixture has no abstract heading.", "source": source},
                result_modules=[{"id": "group-totals", "title": "Group totals", "sources": [source]}],
            )
        child_steps = [
            ("child-instruction", "apa_reading_role", {"operation":"read-assignment","path":str(instruction)}),
            ("child-figure", "apa_reading_role", {"operation":"read-page","source":"paper","page":1}),
            ("child-output", "apa_reading_role", {"operation":"write-output","path":str(draft),"content":json.dumps(evidence)}),
        ]
        if checked:
            child_steps.append(("child-check", "apa_reading_role", {"operation": "check-output", "path": str(draft)}))
        def plan_child(body, tag):
            child_prompt = any("You are a subagent spawned by another session." in str(row.get("content")) for row in body.get("messages",[]) if row.get("role")=="user")
            if child_prompt:
                for name, tool, args_ in child_steps:
                    if name not in server.replied:
                        server.plans[name]=(tool,args_)
                        return name
            return tag
        server.plan_request=plan_child
        result = backend.run(sid,"native-science","执行已登记的派发。",state["host_action"],state["arguments"])
        report["native"] = complete_tool(sid,result,state["host_action"])
        if report["native"].get("status") != "completed":
            raise RuntimeError("native dispatch failed")
        child_id = report["native"]["metadata"]["sessionID"]
        report["child"] = {"id":child_id,"parent":backend.api(child_id)["data"]["parentID"]}
        if report["child"]["parent"]!=sid:
            raise RuntimeError("wrong native parent")
        until = time.monotonic()+90
        parts=[]
        while time.monotonic()<until:
            parts=probe.tool_parts(backend.api(child_id,"/message")["data"])
            child=backend.api(child_id)["data"]
            if child.get("outcome") in {"succeeded","failed"} and child.get("time",{}).get("idle",0)>=child.get("time",{}).get("busy",0):
                break
            time.sleep(.5)
        report["child_tools"]=[{"name":p["tool"],"operation":p["state"].get("input",{}).get("operation"),"status":p["state"].get("status"),"error":p["state"].get("error")} for p in parts]
        report["child_output_receipts"] = [
            p["state"].get("content") for p in parts
            if p["state"].get("input", {}).get("operation") in {"write-output", "check-output"}
        ]
        raw=next((p["state"] for p in parts if p["state"].get("input",{}).get("operation")=="read-page"),{})
        report["page"] = {"status":raw.get("status"),"error":raw.get("error"),
            "parts":[{"type":part["type"],"mime":part.get("mime"),"length":len(part.get("text",part.get("uri","")))}
                     for part in raw.get("content",[])]}
        if raw.get("status") != "completed" or not any(p.get("mime")=="image/png" for p in raw.get("content",[])):
            raise RuntimeError("assigned figure missing")
        if not output.is_file() or json.loads(output.read_text("utf-8"))!=evidence:
            raise RuntimeError("assigned native file missing")
        collected = backend.run(sid,"collect-evidence","接收该角色的实际产物。","apa_reading_role",
                                {"operation":"collect","action_id":state["action_id"]})
        report["collect"]=complete_tool(sid,collected,"apa_reading_role")
        if report["collect"].get("status")!="completed":
            raise RuntimeError("role receipt collection failed")
        report["verified_evidence"]=verified_evidence(instruction.parents[1],child_id,state["action_id"])
        report["status"]="pass"
    except Exception as error:
        report.update(status="fail",error=str(error))
    finally:
        backend.stop()
        server.shutdown()
        server.server_close()
        opt.report.parent.mkdir(parents=True,exist_ok=True)
        opt.report.write_text(json.dumps(report,indent=2,ensure_ascii=False),encoding="utf-8")
    print(report["status"],report.get("error",""),base,flush=True)
    return 0 if report["status"]=="pass" else 1


if __name__=="__main__":
    sys.exit(main())
