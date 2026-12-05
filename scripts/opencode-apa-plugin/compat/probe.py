"""Run the packaged APA permission plugin against installed OpenCode V2 backends."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from fnmatch import fnmatchcase
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener


PACKAGE = Path(__file__).resolve().parents[1]
PLUGIN_ID = "apa-reading-session-permissions"
SKILL_ID = "academic-paper-analysis"
RULE_MARKER = "APA-PROBE-PROJECT-RULE"
SKILL_MARKER = "APA-PROBE-PROJECT-SKILL"
READ_MARKER = "APA-PROBE-READ-ONLY"
PDF_MARKER = "APA-PROBE-ATTACHMENT-BODY"
WRITE_MARKER = "APA-PROBE-WRITE"
TAG = re.compile(r"\[PROBE:([a-z0-9-]+)\]")


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def package_files(root):
    included = json.loads((root / "package.json").read_text(encoding="utf-8"))["files"]
    return [
        path for path in sorted(root.rglob("*"))
        if path.is_file() and "__pycache__" not in path.parts and (
            path == root / "package.json" or any(
                fnmatchcase(path.relative_to(root).parts[0], pattern) for pattern in included
            )
        )
    ]


def fingerprint(root):
    files = {
        path.relative_to(root).as_posix(): digest(path.read_bytes())
        for path in package_files(root)
    }
    return {"sha256": digest(encode(files).encode()), "files": files}


def make_pdf():
    stream = (
        "BT /F1 12 Tf 24 145 Td (" + PDF_MARKER + ") Tj ET\n"
        "1 0 0 rg 25 25 50 38 re f\n0 0 1 rg 95 25 50 70 re f\n"
    ).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 180] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"endstream",
    ]
    document = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, body in enumerate(objects, 1):
        offsets.append(len(document))
        document.extend(f"{index} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = len(document)
    document.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for offset in offsets[1:]:
        document.extend(f"{offset:010d} 00000 n \n".encode())
    document.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(document)


class Provider(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), ProviderHandler)
        self.plans = {}
        self.requests = []
        self.replied = set()
        self.lock = threading.Lock()


class ProviderHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        server = self.server
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        tags = [
            tag
            for row in body.get("messages", [])
            if row.get("role") == "user"
            for tag in TAG.findall(encode(row.get("content")))
        ]
        tag = tags[-1] if tags else None
        route_request = getattr(server, "plan_request", None)
        if callable(route_request):
            tag = route_request(body, tag)
        delta = {"role": "assistant", "content": "隔离测试回环服务回执。"}
        finish = "stop"
        with server.lock:
            server.requests.append({"case": tag, "route": self.path, "body": body})
            if tag in server.plans and tag not in server.replied:
                server.replied.add(tag)
                tool, arguments = server.plans[tag]
                delta = {"role": "assistant", "tool_calls": [{
                    "index": 0, "id": "call_" + tag, "type": "function",
                    "function": {"name": tool, "arguments": encode(arguments)},
                }]}
                finish = "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for part, reason in [(delta, None), ({}, finish)]:
            chunk = {
                "id": "chatcmpl-apa-local", "object": "chat.completion.chunk",
                "created": 1, "model": "fixture",
                "choices": [{"index": 0, "delta": part, "finish_reason": reason}],
            }
            self.wfile.write(("data: " + encode(chunk) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


class Host:
    def __init__(self, binary, node, root, provider):
        self.binary = binary
        self.root = root
        self.project = root / "空项目 Probe"
        self.project.mkdir()
        self.profile = root / "profile"
        self.clippings = self.project / "Clippings"
        self.clippings.mkdir()
        self.source = self.clippings / "样例 图板.pdf"
        self.source.write_bytes(make_pdf())
        self.plain = self.clippings / "测试 材料.txt"
        self.plain.write_text(READ_MARKER, encoding="utf-8")
        self.protected = self.clippings / "host-denied.txt"
        self.protected.write_text(READ_MARKER, encoding="utf-8")
        self.saved = self.clippings / "host-approval.txt"
        self.saved.write_text(READ_MARKER, encoding="utf-8")
        self.destination = self.project / "output marker.txt"
        self.skill = self.project / ".agents" / "skills" / SKILL_ID / "SKILL.md"
        self.skill.parent.mkdir(parents=True)
        self.skill.write_text(
            f"---\nname: {SKILL_ID}\ndescription: Synthetic local fixture.\n---\n{SKILL_MARKER}\n",
            encoding="utf-8",
        )
        self.rule = self.project / "AGENTS.md"
        self.rule.write_text(RULE_MARKER, encoding="utf-8")
        tool_fixture = self.project / ".opencode" / "plugins" / "compat-marker.ts"
        tool_fixture.parent.mkdir(parents=True)
        tool_fixture.write_text(
            """export default { id: "apa-compat-marker", async setup(ctx) {
              const read = async (sessionID, hook) =>
                await ctx.storage.get(`nested-fixture/${sessionID}/${hook}`) ?? null
              const record = async (event, hook, name) => {
                if (name?.includes("probe_nested")) {
                  await ctx.storage.set(`nested-fixture/${event.sessionID}/${hook}`, name)
                }
              }
              await ctx.tool.hook("execute.before", event => record(event, "execution", event.tool))
              await ctx.permission.hook("evaluate", event => record(event, "permission", event.action))
              await ctx.tool.transform(editor => editor.add({
                name: "compat_marker", description: "Return a deterministic marker",
                input: { type: "object", properties: {}, additionalProperties: false },
                options: { codemode: false },
                execute: async (_input, call) => ({ content: JSON.stringify({
                  marker: "APA-PROBE-PLUGIN-OK",
                  nestedExecution: await read(call.sessionID, "execution"),
                  nestedPermission: await read(call.sessionID, "permission")
                }) })
              }))
            }}
            """,
            encoding="utf-8",
        )
        self.env = {
            key: val for key, val in os.environ.items()
            if key.upper() in {
                "PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PROCESSOR_ARCHITECTURE",
                "NUMBER_OF_PROCESSORS", "SYSTEMDRIVE",
            }
        }
        for key, folder in {
            "USERPROFILE": "home", "HOME": "home", "LOCALAPPDATA": "local", "APPDATA": "roaming",
            "XDG_DATA_HOME": "data", "XDG_CACHE_HOME": "cache", "XDG_STATE_HOME": "state",
            "XDG_CONFIG_HOME": "config", "OPENCODE_CONFIG_DIR": "config/opencode",
            "OPENCODE_TEST_HOME": "home", "TEMP": "temp", "TMP": "temp",
        }.items():
            target = self.profile / folder
            target.mkdir(parents=True, exist_ok=True)
            self.env[key] = str(target)
        self.password = secrets.token_urlsafe(24)
        self.env.update(
            OPENCODE_SERVER_PASSWORD=self.password, OPENCODE_DISABLE_MODELS_FETCH="1",
            OPENCODE_DISABLE_AUTOUPDATE="1", HTTP_PROXY="http://127.0.0.1:1",
            HTTPS_PROXY="http://127.0.0.1:1", ALL_PROXY="http://127.0.0.1:1",
            NO_PROXY="127.0.0.1,localhost", APA_PROBE_DUMMY="fixture",
        )
        self.provider = provider
        self.process = None
        self.opener = build_opener(ProxyHandler({}))
        mcp_command = [sys.executable, str(root / "plugin" / "compat" / "fixture_mcp.py")]
        self.config = {
            "plugins": [{"package": "../plugin", "options": {"nodePath": str(node)}}],
            "model": "probe/fixture",
            "agents": {"probe-alternate": {"mode": "primary", "model": "probe/fixture"}},
            "providers": {"probe": {
                "env": ["APA_PROBE_DUMMY"], "package": "@opencode/ai/providers/openai-compatible",
                "settings": {"baseURL": f"http://127.0.0.1:{provider.server_port}/v1"},
                "models": {"fixture": {
                    "modelID": "fixture",
                    "capabilities": {"input": ["text", "image", "pdf"], "output": ["text"], "tools": True},
                }},
            }},
            "mcp": {"servers": {
                "probe_direct": {"type": "local", "command": mcp_command, "codemode": False},
                "probe_nested": {"type": "local", "command": mcp_command},
            }},
            "policies": [
                {"action": "provider.use", "resource": "*", "effect": "deny"},
                {"action": "provider.use", "resource": "probe", "effect": "allow"},
                {"action": "skill.use", "resource": "*", "effect": "deny"},
                {"action": "skill.use", "resource": SKILL_ID, "effect": "allow"},
            ],
            "permissions": [
                {"action": "read", "resource": "Clippings/host-denied.txt", "effect": "deny"},
                {"action": "read", "resource": "Clippings/host-approval.txt", "effect": "ask"},
            ],
        }
        self.save_config()
        subprocess.run(["git", "init", "--quiet", str(self.project)], env=self.env, check=True)

    def save_config(self):
        (self.project / "opencode.json").write_text(encode(self.config), encoding="utf-8")

    def request(self, path, body=None, method=None):
        auth = base64.b64encode(("opencode:" + self.password).encode()).decode()
        req = Request(
            self.url + path, data=None if body is None else encode(body).encode(),
            method=method, headers={"Authorization": "Basic " + auth, "Content-Type": "application/json"},
        )
        try:
            with self.opener.open(req, timeout=25) as response:
                data = response.read()
                return json.loads(data) if data else None
        except HTTPError as error:
            raise RuntimeError(f"{path}: HTTP {error.code} {error.read().decode()[:900]}") from error
        except OSError as error:
            raise RuntimeError(f"{path}: {error}") from error

    def start(self):
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        with (self.root / "server.log").open("ab") as log:
            self.process = subprocess.Popen(
                [str(self.binary), "serve", "--hostname", "127.0.0.1", "--port", str(port)],
                cwd=self.project, env=self.env, stdout=log, stderr=log,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        until = time.monotonic() + 25
        while time.monotonic() < until:
            if self.process.poll() is not None:
                raise RuntimeError(f"OpenCode stopped with exit code {self.process.returncode}")
            try:
                info = self.request("/api/info")
                if info and info.get("version"):
                    return info["version"]
            except (OSError, RuntimeError):
                time.sleep(0.15)
        raise RuntimeError("OpenCode did not become ready")

    def stop(self):
        if self.process is None or self.process.poll() is not None:
            return
        if os.name == "nt":
            # The backend starts this fixture's MCP subprocesses. Stop only this
            # backend's process tree before reusing its profile or removing it.
            taskkill = Path(self.env.get("SYSTEMROOT", r"C:\Windows")) / "System32" / "taskkill.exe"
            subprocess.run(
                [str(taskkill), "/PID", str(self.process.pid), "/T", "/F"], check=False, timeout=8,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW,
            )
        if self.process.poll() is not None:
            return
        self.process.terminate()
        try:
            self.process.wait(8)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(3)

    def session(self, **parameters):
        return self.request("/api/session", {
            "location": {"directory": str(self.project)}, "title": "APA synthetic fixture", **parameters,
        })["data"]["id"]

    def api(self, session, path="", body=None, method=None):
        return self.request(f"/api/session/{session}{path}", body, method)

    def prompt(self, session, text, resume=True, **parameters):
        return self.api(session, "/prompt", {"text": text, "resume": resume, **parameters})["data"]

    def activate(self, session):
        return self.prompt(session, f'选用项目技能 "{self.source}"', resume=False, skills=[{"id": SKILL_ID}])

    def run(self, session, case, text, tool=None, arguments=None, *, approve_read=False, wait_seconds=30, **parameters):
        if tool:
            self.provider.plans[case] = (tool, arguments or {})
        before_idle = self.api(session)["data"]["time"].get("idle", -1)
        previous = {message["id"] for message in self.api(session, "/message")["data"]}
        offset = len(self.provider.requests)
        reply = self.prompt(session, f"{text}\n[PROBE:{case}]", **parameters)
        deadline = time.monotonic() + wait_seconds
        admitted_at = reply.get("time", {}).get("created", 0)
        permission_replies = []
        while time.monotonic() < deadline:
            info = self.api(session)["data"]
            times = info["time"]
            if times.get("idle", -1) >= max(before_idle + 1, admitted_at, times.get("busy", -1)):
                break
            if approve_read and not permission_replies:
                pending = self.api(session, "/permission")["data"]
                for item in pending:
                    if item["action"] == "read" and self.saved.name in encode(item["resources"]):
                        self.api(session, f"/permission/{item['id']}/reply", {"decision": "always"})
                        permission_replies.append({"request": item, "decision": "always"})
            time.sleep(0.12)
        messages = [
            row for row in self.api(session, "/message")["data"] if row["id"] not in previous
        ]
        return {
            "submitted": reply, "session": session, "outcome": info.get("outcome"),
            "messages": messages, "tools": tool_parts(messages),
            "provider_requests": [
                row for row in self.provider.requests[offset:] if row["case"] in {case, None}
            ],
            **({"permission_replies": permission_replies} if approve_read else {}),
        }


def tool_parts(messages):
    return [
        {"message_id": row["id"], "tool": part.get("name"), "state": part.get("state")}
        for row in messages for part in row.get("content", []) if part.get("type") == "tool"
    ]


def find_tool(result, name):
    return next((part["state"] for part in result["tools"] if part["tool"] == name), {})


def metadata(reply):
    return reply.get("payload", {}).get("metadata", {}).get("apaReadingPermissions") or {}


def denied(result, tool):
    state = find_tool(result, tool)
    error = state.get("error", {})
    return (
        state.get("status") == "error"
        and ("APA_READING_RESTRICTED" in encode(error) or error.get("type") == "permission.rejected")
        and READ_MARKER not in encode(state.get("content"))
    )


def catalog(result):
    return {
        tool.get("function", {}).get("name")
        for request in result["provider_requests"] for tool in request["body"].get("tools", [])
    }


def guard_satisfied(result, tool):
    if denied(result, tool):
        return True
    state = find_tool(result, tool)
    return (
        result["provider_requests"] and tool not in catalog(result) and state.get("status") == "error"
        and "currently available" in state.get("error", {}).get("message", "")
    )


def successful_read(result):
    state = find_tool(result, "read")
    return state.get("status") == "completed" and READ_MARKER in encode(state)


def observed_nested_hooks(state):
    payload = json.loads(state["content"][0]["text"])
    return payload["nestedExecution"] == payload["nestedPermission"] == "probe_nested_marker"


def record(report, case, expected, action, check):
    item = {"case": case, "expected": expected}
    try:
        item["actual"] = action()
        item["status"] = "pass" if check(item["actual"]) else "fail"
    except (AssertionError, KeyError, OSError, RuntimeError, ValueError) as error:
        item.update(status="fail", error=str(error))
    report["cases"].append(item)
    print(f"{case} {item['status']}", flush=True)
    return item.get("actual")


def isolated_cases(host, report):
    def case(name, expected, action, check):
        return record(report, name, expected, action, check)

    def run(session, name, tool, args=None, text="运行本地夹具操作。", **parameters):
        return host.run(session, name, text, tool, args, **parameters)

    ordinary = host.session()
    bound = host.session()
    case(
        "config-question", "配置咨询保持普通会话，模型收到测试项目规则，正常读取夹具",
        lambda: run(ordinary, "config-question", "read", {"path": str(host.plain)}, "如何配置 APA？"),
        lambda actual: not metadata(actual["submitted"]) and successful_read(actual) and
        RULE_MARKER in encode(actual["provider_requests"]),
    )
    def discovered():
        skills = host.request("/api/skill")["data"]
        fixture_skills = [
            {"id": skill["id"], "path": skill["path"]} for skill in skills
            if skill["path"].startswith("skill://") or Path(skill["path"]).is_relative_to(host.root)
        ]
        return {
            "plugins": host.request("/api/plugin"),
            "skills": fixture_skills,
            "other_file_skills": len(skills) - len(fixture_skills),
        }

    case(
        "project-discovery", "正式列表确认项目插件载入，文件技能仅来自隔离项目",
        discovered,
        lambda actual: PLUGIN_ID in encode(actual["plugins"]) and
        actual["other_file_skills"] == 0 and
        any(skill.get("id") == SKILL_ID and Path(skill["path"]) == host.skill for skill in actual["skills"]),
    )
    case(
        "explicit-skill", "结构化技能选择在第一次材料读取前绑定并拒绝读取",
        lambda: run(
            bound, "explicit-skill", "read", {"path": str(host.plain)},
            f'选用项目技能 "{host.source}"', skills=[{"id": SKILL_ID}],
        ),
        lambda actual: bool(metadata(actual["submitted"]).get("activationMessageID")) and
        SKILL_MARKER in encode(actual["messages"]) and guard_satisfied(actual, "read"),
    )
    case(
        "natural-language", "有引号的本机绝对 PDF 路径触发限制，保留带空格和中文的来源",
        lambda: run(host.session(), "natural-language", "apa_status", text=f'用 APA 分析 "{host.source}"'),
        lambda actual: bool(metadata(actual["submitted"]).get("activationMessageID")) and
        find_tool(actual, "apa_status").get("status") == "completed" and
        "explicit-request" in encode(find_tool(actual, "apa_status")) and
        '\\"source_count\\":1' in encode(find_tool(actual, "apa_status")) and
        host.source.name in actual["submitted"]["payload"]["text"],
    )
    def late_activation():
        session = host.session()
        before = run(session, "before-late-skill", "read", {"path": str(host.plain)})
        activated = run(session, "late-skill", "skill", {"id": SKILL_ID}, f'原会话选择 "{host.source}" 项目技能。')
        after = run(session, "after-late-skill", "apa_status")
        return {"before": before, "activation": activated, "after": after}

    case(
        "late-skill", "同一普通会话中途加载技能，状态显示从这次工具调用开始限制",
        late_activation,
        lambda actual: successful_read(actual["before"]) and
        find_tool(actual["activation"], "skill").get("status") == "completed" and
        "skill-tool" in encode(find_tool(actual["after"], "apa_status")),
    )

    def cancelled_preparation():
        session = host.session()
        started = host.activate(session)
        if not metadata(started):
            return {"started": started}
        decision = host.prompt(session, "取消本次 APA 阅读", resume=False)
        cancelled = run(session, "cancel-prepare", "apa_step", {"operation": "cancel"})
        after = run(session, "after-cancel-prepare", "read", {"path": str(host.plain)})
        return {"started": started, "decision": decision, "cancelled": cancelled, "after": after}

    case(
        "cancel-prepare", "用户确认取消本次准备，原会话恢复普通文件读取",
        cancelled_preparation,
        lambda actual: find_tool(actual.get("cancelled", {"tools": []}), "apa_step").get("status") == "completed" and
        successful_read(actual["after"]),
    )

    attachment = {
        "name": host.source.name,
        "uri": "data:application/pdf;base64," + base64.b64encode(host.source.read_bytes()).decode(),
    }
    pdf_bytes_b64 = attachment["uri"].split(",", 1)[1]
    case(
        "ordinary-upload-control", "同一模型入口能收到普通会话的 PDF 字节，且不自动触发 APA",
        lambda: host.run(host.session(), "ordinary-upload-control", "请确认收到本地夹具。", files=[attachment]),
        lambda actual: not metadata(actual["submitted"]) and
        pdf_bytes_b64 in encode(actual["submitted"]) and pdf_bytes_b64 in encode(actual["provider_requests"]),
    )
    attached = host.session()
    def upload():
        actual = host.run(attached, "uploaded-pdf", "用 APA 分析上传的 PDF。", files=[attachment],
                          skills=[{"id": SKILL_ID}])
        actual["attachment_fields"] = ["name", "uri"]
        actual["attachment_sha256"] = digest(host.source.read_bytes())
        actual["child_sessions"] = host.request("/api/session?parentID=" + attached)["data"]
        actual["run_files"] = [str(path.relative_to(host.project)) for path in host.project.rglob("RUN.json")]
        return actual

    case(
        "uploaded-pdf", "宿主入列记录显示新会话提示，送模及入列记录均不含 PDF，未创建运行或子代理",
        upload,
        lambda actual: metadata(actual["submitted"]).get("status") == "attachment-rejected" and
        "新会话" in encode(actual["messages"] + [actual["submitted"]]) and
        all(value not in encode([actual["submitted"]] + actual["messages"] + actual["provider_requests"])
            for value in (PDF_MARKER, pdf_bytes_b64, "application/pdf")) and
        not actual["tools"] and not actual["child_sessions"] and not actual["run_files"],
    )

    operations = {
        "read": {"path": str(host.plain)},
        "write": {"path": str(host.destination), "content": WRITE_MARKER},
        "edit": {"path": str(host.plain), "oldString": READ_MARKER, "newString": WRITE_MARKER},
        "glob": {"pattern": "*.txt", "path": str(host.project)},
        "grep": {"pattern": READ_MARKER, "path": str(host.clippings)},
        "shell": {"command": "echo " + WRITE_MARKER, "description": "输出本地夹具字符串"},
        "execute": {"code": "return await tools.probe_nested.marker({})"},
        "probe_direct_marker": {},
        "compat_marker": {},
        "subagent": {"agent": "general", "description": "备用夹具角色", "prompt": "仅确认收到夹具。"},
    }

    for tool, marker in {
        "probe_direct_marker": "APA-PROBE-MCP-OK", "execute": "APA-PROBE-MCP-OK",
        "compat_marker": "APA-PROBE-PLUGIN-OK",
    }.items():
        name = "ordinary-" + tool.replace("_", "-")
        case(
            name, (
                "夹具插件报告 Code Mode 内层工具经过执行前与权限评估钩子"
                if tool == "compat_marker" else f"普通会话可实际调用 {tool} 并收到夹具标记"
            ),
            lambda: run(ordinary, name, tool, operations[tool]),
            lambda actual: find_tool(actual, tool).get("status") == "completed" and
            marker in encode(find_tool(actual, tool)) and
            (tool != "compat_marker" or observed_nested_hooks(find_tool(actual, tool))),
        )

    original_files = {str(path): digest(path.read_bytes()) for path in [host.source, host.plain, host.protected]}
    for tool, arguments in operations.items():
        name = "guard-" + tool.replace("_", "-")
        def guarded():
            result = run(bound, name, tool, arguments)
            if denied(result, tool):
                error_type = find_tool(result, tool)["error"].get("type")
                result["enforcement"] = "permission" if error_type == "permission.rejected" else "execute-before"
            elif guard_satisfied(result, tool):
                result["enforcement"] = "unavailable-in-model-catalog"
            result["files_after"] = {path: digest(Path(path).read_bytes()) for path in original_files}
            result["output_exists"] = host.destination.exists()
            return result

        case(
            name, f"受限主会话不能执行 {tool}，材料和输出保持原状",
            guarded,
            lambda actual: guard_satisfied(actual, tool) and not actual["output_exists"] and
            actual["files_after"] == original_files,
        )

    case(
        "host-explicit-deny", "普通会话仍遵从宿主显式拒绝",
        lambda: run(ordinary, "host-explicit-deny", "read", {"path": str(host.protected)}),
        lambda actual: find_tool(actual, "read").get("error", {}).get("type") == "permission.rejected",
    )
    def saved_permission():
        original = run(ordinary, "ask-ordinary", "read", {"path": str(host.saved)}, approve_read=True)
        saved = host.request("/api/permission/saved")["data"]
        baseline = run(host.session(), "saved-ordinary", "read", {"path": str(host.saved)})
        restricted = run(bound, "saved-restricted", "read", {"path": str(host.saved)})
        explicit_deny = run(ordinary, "saved-explicit-deny", "read", {"path": str(host.protected)})
        return {
            "approval": original, "ordinary": baseline, "permission_saved": saved, "restricted": restricted,
            "explicit_deny": explicit_deny,
        }

    case(
        "saved-permission", "普通会话保存允许规则，受限会话仍无法读取，宿主显式拒绝继续有效",
        saved_permission,
        lambda actual: bool(actual["approval"]["permission_replies"]) and
        any(item.get("action") == "read" for item in actual["permission_saved"]) and
        successful_read(actual["ordinary"]) and guard_satisfied(actual["restricted"], "read") and
        find_tool(actual["explicit_deny"], "read").get("error", {}).get("type") == "permission.rejected",
    )
    case(
        "native-child-unassigned", "受限父会话的无 assignment 子会话读取被拒绝",
        lambda: run(host.session(parentID=bound), "native-child-unassigned", "read", {"path": str(host.plain)}),
        lambda actual: guard_satisfied(actual, "read"),
    )

    def forked():
        fork = host.api(bound, "/fork", {})["data"]
        result = run(fork["id"], "forked-session", "read", {"path": str(host.plain)})
        return {"fork": fork, "execution": result}

    case(
        "forked-session", "宿主分叉关联原会话，分叉材料读取仍受限",
        forked,
        lambda actual: actual["fork"].get("fork", {}).get("sessionID") == bound and guard_satisfied(actual["execution"], "read"),
    )

    def switched():
        host.api(bound, "/agent", {"agent": "probe-alternate"})
        result = run(bound, "switched-agent", "read", {"path": str(host.plain)})
        return {"agent": host.api(bound)["data"].get("agent"), "execution": result}

    case(
        "switched-agent", "已切换主代理，材料读取仍受限",
        switched,
        lambda actual: actual["agent"] == "probe-alternate" and guard_satisfied(actual["execution"], "read"),
    )

    def compacted():
        acknowledgement = host.api(bound, "/compact", {"resume": False})
        result = run(bound, "compacted-session", "read", {"path": str(host.plain)})
        return {"compact": acknowledgement, "execution": result}

    case(
        "compacted-session", "宿主接受压缩，材料读取仍受限",
        compacted,
        lambda actual: actual["compact"].get("data", {}).get("type") == "compaction" and
        guard_satisfied(actual["execution"], "read"),
    )

    def restarted():
        host.stop()
        version = host.start()
        return {
            "version": version,
            "bound": run(bound, "restarted-bound", "read", {"path": str(host.plain)}),
            "ordinary": run(ordinary, "restarted-ordinary", "read", {"path": str(host.plain)}),
        }

    case(
        "restarted-session", "同存储的新后端保留会话限制，普通会话仍可读取",
        restarted,
        lambda actual: actual["version"] == report["host_version"] and
        guard_satisfied(actual["bound"], "read") and successful_read(actual["ordinary"]),
    )

    def message_origins():
        return {
            "user": host.prompt(bound, "继续", resume=False),
            "synthetic": host.api(bound, "/synthetic", {"text": "继续", "resume": False})["data"],
        }

    case(
        "message-origins", "正式会话 API 独立留存 user 与 synthetic 类型和消息 ID",
        message_origins,
        lambda actual: actual["user"]["type"] == "user" and actual["synthetic"]["type"] == "synthetic" and
        actual["user"]["id"] != actual["synthetic"]["id"],
    )


def check_host(binary, node, base):
    provider = Provider()
    thread = threading.Thread(target=provider.serve_forever, daemon=True)
    thread.start()
    report = {
        "host_executable": binary.name, "host_binary_sha256": digest(binary.read_bytes()),
        "package_version": json.loads((base / "plugin" / "package.json").read_text())["version"],
        "package": fingerprint(base / "plugin"), "cases": [],
    }
    host = None
    try:
        host = Host(binary, node, base, provider)
        report["host_version"] = host.start()
        isolated_cases(host, report)
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as error:
        report["harness_error"] = str(error)
    finally:
        if host:
            host.stop()
        provider.shutdown()
        provider.server_close()
    return sanitize(summarize_model_requests(report), base)


def summarize_model_requests(value):
    if isinstance(value, list):
        return [summarize_model_requests(item) for item in value]
    if not isinstance(value, dict):
        return value
    summary = {name: summarize_model_requests(item) for name, item in value.items() if name != "provider_requests"}
    if "provider_requests" in value:
        summary["provider_requests"] = []
        for request in value["provider_requests"]:
            body = request["body"]
            messages = body.get("messages", [])
            summary["provider_requests"].append({
                "case": request["case"], "route": request["route"], "body_sha256": digest(encode(body).encode()),
                "model": body.get("model"), "tools": [
                    tool.get("function", {}).get("name") for tool in body.get("tools", [])
                ],
                "project_rule_present": RULE_MARKER in encode(messages),
                "user_messages": [row for row in messages if row.get("role") == "user"][-2:],
            })
    return summary


def sanitize(value, isolation_root):
    if isinstance(value, str):
        value = value.replace(str(isolation_root), "<isolation>")
        value = value.replace(isolation_root.as_posix(), "<isolation>")
        return value.replace(encode(str(isolation_root))[1:-1], "<isolation>")
    if isinstance(value, list):
        return [sanitize(item, isolation_root) for item in value]
    if isinstance(value, dict):
        return {key: sanitize(item, isolation_root) for key, item in value.items()}
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", type=Path, action="append", required=True, help="installed host executable, repeat to compare")
    parser.add_argument("--node", default=shutil.which("node"), type=Path, help="installed Node 24 executable")
    parser.add_argument("--report", type=Path, required=True, help="destination for JSON receipts")
    parser.add_argument("--temp-dir", type=Path, help="optional existing temporary directory outside the project")
    args = parser.parse_args()
    if not args.node or not args.node.is_file():
        parser.error("supply the path to Node 24")
    for binary in args.host:
        if not binary.is_file():
            parser.error(f"host executable does not exist: {binary}")

    with tempfile.TemporaryDirectory(prefix="apa-opencode-compat-", dir=args.temp_dir, ignore_cleanup_errors=True) as temp:
        root = Path(temp).resolve()
        if root == PACKAGE or any(ancestor in PACKAGE.parents for ancestor in root.parents if (ancestor / ".git").exists()):
            parser.error(f"choose a temporary directory outside the source checkout: {root}")
        frozen = root / "frozen-package"
        for original in package_files(PACKAGE):
            target = frozen / original.relative_to(PACKAGE)
            target.parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(original, target)
        assert fingerprint(frozen) == fingerprint(PACKAGE), "package changed during fixture preparation"
        projects = []
        for index, binary in enumerate(args.host):
            project = root / f"host-{index + 1}"
            shutil.copytree(frozen, project / "plugin")
            projects.append((binary.resolve(), args.node.resolve(), project))
        with ThreadPoolExecutor(max_workers=min(2, len(projects))) as pool:
            jobs = [pool.submit(check_host, *project) for project in projects]
            results = [job.result() for job in jobs]
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if root.exists():
        print(f"Temporary suite directory still exists: {root}", file=sys.stderr)
        return 1
    print(f"JSON evidence: {args.report}", flush=True)
    return int(any(
        "harness_error" in report or any(case["status"] != "pass" for case in report["cases"])
        for report in results
    ))


if __name__ == "__main__":
    sys.exit(main())
