// The compatibility fixture replaces only the APA state backend. OpenCode executes the shipped
// hooks, native subagent tool and role I/O, then the host's actual replies reach this recorder.
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function createBridge({ directory }) {
  const runRoot = join(directory, 'role-run');
  const parseRoot = join(runRoot, 'parsed');
  const read = path => readFile(path, 'utf8');
  return {
    inspectPause: async () => ({ pause: null }),
    async invoke({ operation, binding, host }) {
      if (operation !== 'next') return { status: binding.runId ? 'fixture-running' : 'fixture-ready' };
      const index = binding.fixtureNext ?? 0;
      if (index >= 2) return { action: 'wait' };
      await mkdir(join(runRoot, 'native'), { recursive: true });
      await mkdir(join(runRoot, 'instructions'), { recursive: true });
      await mkdir(parseRoot, { recursive: true });
      const name = ['evidence', 'methods'][index];
      const path = join(runRoot, 'instructions', name + ' 中文.txt');
      const action = { action: 'dispatch', role: name, stage: 'science', run_id: 'role-run', action_id: 'fixture-' + name,
        input_fingerprint: 'sha256:synthetic-' + name, port: 'current-collaboration', host_action: 'subagent',
        arguments: { agent: 'general', description: 'Fixture ' + name, prompt: path } };
      Object.assign(binding, { runId: 'role-run', runRoot, pendingAction: action, fixtureNext: index + 1 });
      await host.saveBinding(binding);
      return action;
    },
    async inspectAction(_binding, action) {
      const assignment = { task_id: action.role, role: action.role, native_path: 'native/' + action.role + ' 中文.json' };
      const instruction = action.arguments.prompt;
      const bytes = await readFile(instruction);
      const request = {
        instruction_file: { path: instruction, sha256: sha(bytes), byte_length: bytes.length },
        packet: { host_action_scope: { output_path: join(runRoot, assignment.native_path),
          dispatch: { result_handle: { source: 'text', pattern: 'sessionID: (ses_[A-Za-z0-9]+)' } } } },
      };
      return { action, runRoot, parseRoot, codeRoot: join(directory, 'fixture-code'), assignment, request };
    },
    async recordEvent(binding, event, evidence) {
      if (await read(join(directory, 'fixture-admission.txt')) !== 'accept') throw new Error('FIXTURE_INTERRUPTED_BEFORE_APA_OBSERVATION');
      await appendFile(join(directory, 'fixture-ledger.jsonl'), JSON.stringify({ sessionID: binding.sessionID, event, raw: evidence.rawResult }) + '\n');
      return { status: 'observed' };
    },
  };
}
