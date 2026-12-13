import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readJson } from './bridge-runtime.mjs';
import { hostRoleDeclarations, selectedHostRoles } from './bridge-host-api.mjs';

const execFileAsync = promisify(execFile);
const source = 'https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/tool/plugin/subagent.ts';
const contract = 'opencode:session.context.tools.subagent';
const observation = (reference, method, text, extra) => ({
  status: 'pass',
  source: 'observed',
  reference,
  method,
  observation: text,
  ...extra,
});
const declaration = (...args) => ({ ...observation(...args), source: 'tool-declaration' });

export function modelSelector(model) {
  if (!model?.providerID || !model.id) return null;
  return model.providerID + '/' + model.id + (model.variant ? '#' + model.variant : '');
}

function supportedModels(data) {
  if (!Array.isArray(data)) return [];
  const values = new Set();
  for (const model of data) {
    if (model.enabled === false || model.type && model.type !== 'chat') continue;
    const base = modelSelector(model);
    if (!base) continue;
    values.add(base);
    for (const variant of model.variants ?? []) {
      if (typeof variant.id === 'string' && variant.id) values.add(modelSelector({ ...model, variant: variant.id }));
    }
  }
  return [...values].sort().map(model => ({ model, reasoning_efforts: [] }));
}

function nativeDispatch(saved, schema, agents) {
  if (saved?.name !== 'opencode' || schema?.type !== 'object' || !Array.isArray(schema.required)) return null;
  const dispatch = saved.dispatch;
  const selected = Array.isArray(agents) ? agents.find(agent => agent.id === dispatch?.fixed_arguments?.agent) : undefined;
  if (!selected || selected.mode === 'primary' || dispatch.tool !== 'subagent' ||
    dispatch.instruction_argument !== 'prompt' || dispatch.task_name_argument !== 'description' ||
    dispatch.effort_argument !== null || dispatch.fresh_context !== null ||
    !['model', null].includes(dispatch.model_argument) || dispatch.model_argument === null && selected.model ||
    Object.keys(dispatch.fixed_arguments).join() !== 'agent' ||
    !['agent', 'description', 'prompt'].every(name => schema.required.includes(name) && schema.properties?.[name]) ||
    dispatch.model_argument === 'model' && schema.properties?.model?.type !== 'string') return null;
  return dispatch;
}

export async function selectedPython(root, parser) {
  if (!parser?.runtime_home) return undefined;
  const executable = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  const path = resolve(root, parser.python ?? join(parser.runtime_home, 'venv', executable));
  try {
    if (!(await stat(path)).isFile()) return undefined;
    return path;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

const available = async fn => {
  try { return await fn(); } catch { return undefined; }
};
const data = response => response?.data ?? response;

export async function collectRuntimeEvidence({ directory, binding, host, prepared, services }) {
  const config = await readJson(join(directory, 'config', 'apa.local.json'));
  const context = host?.hostContext ?? binding.hostContext;
  const [session, tools, agents, models, python] = await Promise.all([
    available(() => host.getSession(binding.sessionID)),
    available(() => host.ctx.tool.list()),
    available(() => host.ctx.agent.list()),
    available(() => host.ctx.model.list()),
    selectedPython(directory, config.parser),
  ]);
  const schema = context?.tools?.subagent;
  const declared = name => Array.isArray(tools) && tools.some(tool => tool.id === name);
  const dispatch = declared('subagent') ? nativeDispatch(config.host, schema, data(agents)) : null;
  const model = modelSelector(context?.model ?? session?.model);
  const modelInventory = supportedModels(data(models));
  const requirements = dispatch ? { tool: dispatch.tool, required_arguments: schema.required, reference: contract } : undefined;
  const continuation = dispatch && schema.properties?.sessionID && !schema.required.includes('sessionID');
  const hostProfile = {
    schema_version: 'apa-host-profile-1.0',
    detected_at: new Date().toISOString(),
    host: 'opencode',
    session: { model, reasoning_effort: null },
    models: modelInventory,
    dispatch,
    sources: { session: model ? 'system-context' : 'unavailable', models: modelInventory.length ? 'tool-schema' : 'unavailable', dispatch: 'tool-schema' },
    ...(requirements ? { tool_requirements: { dispatch: requirements, ...(continuation ? { continuation: requirements } : {}) } } : {}),
    ...(continuation ? {
      capabilities: {
        task_continuation: {
          status: 'detected',
          method: 'subagent sessionID',
          scope: 'current-session',
          evidence: [{ source: 'tool-schema', reference: contract }],
          limitations: [],
          continuation: {
            tool: 'subagent',
            handle_argument: 'sessionID',
            instruction_argument: 'prompt',
            same_context: true,
            requires_same_parent_session: true,
            original_host_accessible: true,
            from_dispatch_arguments: { agent: 'agent', description: 'description' },
          },
        },
      },
    } : {}),
  };
  const roleTool = declared('apa_reading_role');
  const evidence = {
    ...(session?.id === binding.sessionID ? {
      current_host: { name: 'opencode', session_id: session.id, reference: 'opencode:session.get:' + session.id },
    } : {}),
    ...(dispatch ? {
      dispatch: { source: 'tool-schema', tool: dispatch.tool, reference: contract },
      fresh_context: { source: 'host-docs', reference: source, blank_context: true },
    } : {}),
    ...(roleTool && declared('read') ? {
      file_read: { status: 'pass', reference: 'opencode:tool.list:read,apa_reading_role' },
    } : {}),
    ...(prepared?.scientificInput?.sources?.length && binding.activationMessageID ? {
      input: { status: 'pass', reference: 'opencode:user:' + binding.activationMessageID + ':prepared-source' },
    } : {}),
    results_tools: {},
  };
  if (roleTool) {
    evidence.results_tools.visual_read = declaration('opencode:tool.list:apa_reading_role', 'frozen role image operation', 'APA role I/O is registered');
    evidence.results_tools.file_read = declaration('opencode:tool.list:apa_reading_role', 'frozen role file operation', 'APA role I/O is registered');
  }
  if (python) {
    const reference = 'config/apa.local.json:parser.python';
    evidence.results_tools.python = observation(reference, 'stat', 'Selected Python exists', { path: python });
    const check = await available(() => execFileAsync(python, ['-c', 'import fitz; print("fitz")'], {
      cwd: directory, windowsHide: true, timeout: 10000, maxBuffer: 4096,
    }));
    if (check?.stdout.trim() === 'fitz') evidence.results_tools.libraries = observation(reference, 'import fitz', 'Selected Python imported fitz', { names: ['fitz'] });
  }
  const roles = hostRoleDeclarations({
    choices: selectedHostRoles(config, prepared?.sourceLanguage ?? prepared?.runControl?.reading_first_binding?.source_language),
    models: data(models), agents: data(agents), dispatch, activeProvider: (context?.model ?? session?.model)?.providerID,
    roleTool, fitz: evidence.results_tools.libraries?.status === 'pass', services,
  });
  if (roles.routes.length) {
    hostProfile.role_model_routes = roles.routes;
    evidence.host_api = roles.evidence;
  }
  return { kind: 'runtime-evidence', hostProfile, evidence };
}
