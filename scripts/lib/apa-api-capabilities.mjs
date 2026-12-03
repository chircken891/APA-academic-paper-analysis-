import { readFileSync } from 'node:fs';
const GO_MODELS_ENDPOINT = 'https://opencode.ai/inference/go/v1/models';
const checkedInCatalogue = new URL('../../config/opencode-go-models.json', import.meta.url);
const provider = 'opencode-go';
const legacyModel = 'deepseek-v4.1-flash';
const legacyEfforts = ['high', 'max'];
const modelId = /^[a-z0-9][a-z0-9.-]{0,95}$/i;
const effortId = /^[a-z][a-z0-9-]{0,31}$/;
const invalid = () => { throw new Error('APA_API_CAPABILITIES_INVALID'); };
const validEfforts = values => Array.isArray(values) && new Set(values).size === values.length
  && values.every(value => typeof value === 'string' && effortId.test(value));

/** Extract the task-capable models and adjustable levels documented by the Go catalogue endpoint. */
export function readOpenCodeGoModels(catalogue, { apiKey } = {}) {
  if (!Array.isArray(catalogue?.data)) invalid();
  const rows = catalogue.data.filter(row => typeof row?.id === 'string' && modelId.test(row.id)
    && (!apiKey || !row.id.includes(apiKey)));
  const modelIds = [...new Set(rows.map(row => row.id))];
  if (!modelIds.length) invalid();
  const models = new Map();
  for (const row of rows) {
    if (row.type !== 'chat' || row.capabilities?.tools?.supported !== true) continue;
    const reasoning = row.capabilities?.reasoning;
    const efforts = reasoning?.effort ?? [];
    if (!validEfforts(efforts) || (efforts.length && reasoning?.supported !== true)) invalid();
    if (models.has(row.id)) invalid();
    const imageInput = Array.isArray(row.modalities?.input)
      ? row.modalities.input.some(value => typeof value === 'string' && value.startsWith('image/'))
      : undefined;
    models.set(row.id, {
      id: row.id, efforts, reasoning_supported: reasoning?.supported === true,
      ...(imageInput === undefined ? {} : { image_input: imageInput })
    });
  }
  return {
    provider, model_ids: modelIds, verified_efforts: {},
    ...(rows.some(row => typeof row.type === 'string') ? { model_capabilities: [...models.values()] } : {})
  };
}

/** Read the service catalogue in the current process. Its entries do not establish inference entitlement. */
export async function discoverOpenCodeGoModels({ apiKey, fetcher = globalThis.fetch } = {}) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('APA_API_CREDENTIAL_REQUIRED');
  try {
    const response = await fetcher(GO_MODELS_ENDPOINT, {
      headers: { authorization: 'Bearer ' + apiKey, 'user-agent': 'APA-Model-Discovery/1.0' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error('APA_API_MODELS_UNAVAILABLE');
    return readOpenCodeGoModels(await response.json(), { apiKey });
  } catch {
    throw new Error('APA_API_MODELS_UNAVAILABLE');
  }
}

export function loadExternalApiCapabilities(filename) {
  let catalogue;
  try { catalogue = JSON.parse(readFileSync(filename, 'utf8')); } catch { invalid(); }
  if (!catalogue || catalogue.provider !== provider
    || Object.keys(catalogue).some(key => !['model_ids', 'provider', 'verified_efforts', 'model_capabilities'].includes(key))
    || !Array.isArray(catalogue.model_ids) || !catalogue.model_ids.length
    || catalogue.model_ids.some(id => typeof id !== 'string' || !modelId.test(id))
    || !catalogue.verified_efforts || typeof catalogue.verified_efforts !== 'object' || Array.isArray(catalogue.verified_efforts)) invalid();

  const ids = new Set(catalogue.model_ids);
  const detailed = Object.hasOwn(catalogue, 'model_capabilities');
  const capabilities = detailed ? catalogue.model_capabilities
    : ids.has(legacyModel) ? [{ id: legacyModel, efforts: legacyEfforts, reasoning_supported: true }] : [];
  if (!Array.isArray(capabilities) || capabilities.some(row => !row || !ids.has(row.id)
    || Object.keys(row).some(key => !['efforts', 'id', 'image_input', 'reasoning_supported'].includes(key))
    || (Object.hasOwn(row, 'image_input') && typeof row.image_input !== 'boolean') || typeof row.reasoning_supported !== 'boolean'
    || !validEfforts(row.efforts) || (row.efforts.length && !row.reasoning_supported))) invalid();
  const available = new Map(capabilities.map(row => [row.id, row.efforts]));
  if (available.size !== capabilities.length || Object.entries(catalogue.verified_efforts).some(([id, efforts]) =>
    !available.has(id) || !validEfforts(efforts) || efforts.some(effort => !available.get(id).includes(effort)))) invalid();

  return {
    provider,
    models: capabilities.map(({ id, efforts, reasoning_supported: reasoningSupported, image_input: imageInput }) => {
      const observed = Object.hasOwn(catalogue.verified_efforts, id) ? catalogue.verified_efforts[id] : [];
      return {
        id,
        ...(detailed ? { reasoningSupported } : {}),
        ...(imageInput === undefined ? {} : { imageInput }),
        efforts: efforts.map(value => ({ value, status: observed.includes(value) ? 'observed' : 'declared' }))
      };
    }),
    catalogOnlyModelCount: ids.size - capabilities.length,
    accountCatalogConfirmed: true
  };
}

/** Use the checked-in service catalogue, or a current Go discovery supplied by the caller. */
export function openCodeGoModelCapability(model, catalogue = loadExternalApiCapabilities(checkedInCatalogue)) {
  return catalogue.models.find(row => row.id === model);
}

export function isOpenCodeGoModelSelection(model, effort, catalogue) {
  const selected = openCodeGoModelCapability(model, catalogue);
  return !!selected && (selected.efforts.length
    ? selected.efforts.some(({ value }) => value === effort)
    : effort === undefined);
}
