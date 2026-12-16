import { createHash } from 'node:crypto';

const science = ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration'];
export function selectedHostRoles(config, language) {
  const roles = Object.fromEntries(science.map(role => [role, config.models?.overrides?.[role] ?? config.models?.science]));
  Object.assign(roles, config.models?.roles);
  if (language === 'en') delete roles['chinese-writer'];
  if (language === 'zh-CN') delete roles['english-writer'];
  if (config.reading?.presentation_mode === 'writer') delete roles['reading-editor'];
  return Object.fromEntries(Object.entries(roles).filter(([, choice]) => choice?.mode === 'host-api'));
}

export const hostScopeReply = /^授权(每篇)?宿主角色 ([a-z-]+(?:,[a-z-]+)*) 读取(本篇|各篇)已登记材料$/u;
export function hostApiApproval(binding, choices, paths, { batch = Boolean(binding.batchId || binding.batchMember
  || binding.sourcePaths?.length > 1 && binding.sourceMode !== 'supplements'), allowSubset = false } = {}) {
  const required = Object.keys(choices);
  if (!required.length) return undefined;
  for (const message of [...(binding.admittedMessages ?? [])].reverse()) {
    const match = message.messageID && hostScopeReply.exec(message.text);
    if (!match) continue;
    const [, each, selected, scope] = match;
    if (Boolean(each) !== (scope === '各篇') || batch && !each || !batch && !allowSubset && each) continue;
    const roles = selected.split(',');
    if (new Set(roles).size !== roles.length || !required.every(role => roles.includes(role)) ||
      !allowSubset && roles.length !== required.length) continue;
    return { authorization_id: 'opencode-' + createHash('sha256').update(JSON.stringify([binding.sessionID, message.messageID])).digest('hex'),
      roles: allowSubset ? required : roles, read_paths: [...new Set(paths)] };
  }
}

// A choice is frozen only when it matches the current public host inventories.
export function hostRoleDeclarations({ choices, models, agents, dispatch, activeProvider, roleTool, fitz, services = {} }) {
  const routes = new Map(), evidence = {};
  if (!dispatch || !roleTool || !Array.isArray(models)) return { routes: [], evidence };
  for (const [role, choice] of Object.entries(choices)) {
    const match = models.find(model => model.enabled !== false && model.capabilities?.tools &&
      model.providerID === choice.provider && [model.id, model.providerID + '/' + model.id].includes(choice.model));
    if (!match) continue;
    const effort = choice.reasoning_effort;
    if (effort && !match.variants?.some(variant => variant.id === effort)) continue;
    const selector = match.providerID + '/' + match.id + (effort ? '#' + effort : '');
    const service = services[choice.provider] ?? (activeProvider === choice.provider
      ? { credential: 'host-login', reference: 'opencode:current-session/provider/' + choice.provider } : null);
    if (!service || !['host-login','host-reference'].includes(service.credential)) continue;
    let args, proof;
    if (dispatch.model_argument === 'model') {
      args = { model: selector };
      proof = { source: 'tool-enumeration', reference: 'opencode:model.list/' + selector, revision: selector };
    } else {
      const named = (agents ?? []).filter(agent => agent.mode === 'subagent' && agent.hidden !== true &&
        [agent.model, agent.request?.model].some(model => model && (typeof model === 'string' ? model : model.providerID + '/' + model.id + (model.variant ? '#' + model.variant : '')) === selector));
      if (named.length !== 1) continue;
      args = { agent: named[0].id };
      proof = { source: 'registered-mapping', reference: 'opencode:agent.list/' + named[0].id, revision: selector, selector_argument: 'agent' };
    }
    const { provider, model, reasoning_effort } = choice;
    const selected = { provider, model, ...(reasoning_effort ? { reasoning_effort } : {}) };
    routes.set(JSON.stringify(selected), { ...selected, proof, arguments: args, service });
    const capabilities = ['independent_context','file_read','owned_write','translation_progress'];
    if (fitz && match.capabilities.input?.includes('image')) capabilities.push('visual_read','resource_process');
    evidence[role] = { ...selected, source: 'tool-declaration', status: 'pass', reference: proof.reference, capabilities };
  }
  return { routes: [...routes.values()], evidence };
}
