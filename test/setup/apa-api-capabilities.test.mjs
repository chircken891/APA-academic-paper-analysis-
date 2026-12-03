import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { discoverOpenCodeGoModels, isOpenCodeGoModelSelection, loadExternalApiCapabilities, openCodeGoModelCapability, readOpenCodeGoModels } from '../../scripts/lib/apa-api-capabilities.mjs';

function catalogueFile(t, catalogue) {
  const dir = mkdtempSync(join(tmpdir(), 'apa-go-catalogue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'models.json');
  writeFileSync(path, JSON.stringify(catalogue));
  return path;
}

const chat = (id, { effort, tools = true } = {}) => ({
  id, type: 'chat', capabilities: { tools: { supported: tools }, reasoning: { supported: true, effort } }
});

test('Go API discovery offers every tool-capable chat model with its own adjustable levels', async t => {
  const catalogue = await discoverOpenCodeGoModels({ apiKey: 'synthetic', fetcher: async () => Response.json({
    data: [
      chat('deepseek-v4.1-flash', { effort: ['low', 'high', 'max'] }),
      chat('qwen4-max', { effort: ['low', 'high', 'xhigh'] }),
      chat('mimo-v2.6-pro'),
      chat('text-only', { tools: false }),
      { id: 'text-embedding', type: 'embedding' },
      { id: 'decision', type: 'decision' }
    ]
  }) });
  catalogue.verified_efforts['deepseek-v4.1-flash'] = ['high', 'max'];
  assert.deepEqual(loadExternalApiCapabilities(catalogueFile(t, catalogue)), {
    provider: 'opencode-go',
    models: [
      { id: 'deepseek-v4.1-flash', reasoningSupported: true, efforts: [{ value: 'low', status: 'declared' }, { value: 'high', status: 'observed' }, { value: 'max', status: 'observed' }] },
      { id: 'qwen4-max', reasoningSupported: true, efforts: ['low', 'high', 'xhigh'].map(value => ({ value, status: 'declared' })) },
      { id: 'mimo-v2.6-pro', reasoningSupported: true, efforts: [] }
    ],
    catalogOnlyModelCount: 3,
    accountCatalogConfirmed: true
  });
});

test('Go catalogue readback rejects claims of unlisted reasoning effort', t => {
  const catalogue = readOpenCodeGoModels({ data: [chat('qwen4-max', { effort: ['low', 'high', 'xhigh'] })] });
  catalogue.verified_efforts['qwen4-max'] = ['max'];
  const path = catalogueFile(t, catalogue);
  assert.throws(() => loadExternalApiCapabilities(path), /APA_API_CAPABILITIES_INVALID/);
});

test('selection validation uses the chosen catalogue and reports only declared image support', t => {
  const result = readOpenCodeGoModels({
    data: [
      { ...chat('new-vision'), modalities: { input: ['text', 'image/png'] } },
      { ...chat('new-text', { effort: ['low'] }), modalities: { input: ['text'] } }
    ]
  });
  const current = loadExternalApiCapabilities(catalogueFile(t, result));
  assert.equal(openCodeGoModelCapability('new-vision', current).imageInput, true);
  assert.equal(openCodeGoModelCapability('new-text', current).imageInput, false);
  assert.equal(isOpenCodeGoModelSelection('new-vision', undefined, current), true);
  assert.equal(isOpenCodeGoModelSelection('new-vision', 'low', current), false);
  assert.equal(isOpenCodeGoModelSelection('new-text', 'low', current), true);
  assert.equal(isOpenCodeGoModelSelection('new-text', 'max', current), false);
  assert.equal(isOpenCodeGoModelSelection('deepseek-v4.1-flash', 'low'), true);
});
