import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runPreparseWorker, startPreparse } from '../../../scripts/v3/reading-preparse.mjs';

const english = 'The analysis was conducted with the exact data that were available from this study and was checked for consistency.';
const chinese = '本研究比较了两类图像中的统计特征。我们采用同一套方法对两组结果进行重复核验，所有结果均来自模拟样本。';

export function mockPreparse({ language = 'en', failure = false, calls = [], image = 'images/panel.png' } = {}) {
  return {
    checkMineruRuntime: async () => ({ ok: true, version: 'synthetic-mineru', configVersion: 'synthetic-config' }),
    runMineru: async ({ sourcePath, outputPath }) => {
      calls.push(sourcePath);
      if (failure === true || failure === sourcePath) throw Object.assign(new Error('Fixture parser failure'), { code: 'FIXTURE_MINERU_FAILED' });
      await mkdir(join(outputPath, 'images'), { recursive: true });
      await writeFile(join(outputPath, 'images', 'panel.png'), 'synthetic image');
      const text = language === 'en' ? english : language === 'zh-CN' ? chinese : 'Ambiguous';
      await writeFile(join(outputPath, 'content_list.json'), JSON.stringify([{ type: 'text', text },
        { type: 'image', img_path: image, page_idx: 0 }]));
      await writeFile(join(outputPath, 'middle_json.json'), JSON.stringify({ pages: [{ image_path: image }] }));
      return 'synthetic-mineru';
    },
  };
}

export function simulatePreparse(marker, options) {
  return startPreparse(marker, { launch: (_ctx, { attempt }) => runPreparseWorker(marker, attempt, { dependencies: mockPreparse(options) }) });
}

export async function claimFixtureReading(options, { checkout = fileURLToPath(new URL('../../../', import.meta.url)) } = {}) {
  const { repoRoot: vaultRoot, runId, scientificInput, authorizationId, evidence, hostProfile } = options;
  const sessionID = evidence?.current_host?.session_id ?? 'preparse-fixture-' + runId;
  const origin = { sessionID, activationMessageID: 'synthetic-' + authorizationId };
  const load = name => import(pathToFileURL(join(checkout, 'scripts', 'v3', name + '.mjs')).href);
  const { prepareSingleReading } = await load('reading-batch');
  const { runReadingIntake } = await load('reading-intake');
  const [main, ...supplements] = scientificInput.sources;
  const prepared = await prepareSingleReading({ vaultRoot, origin, paper: { runId, pdf: main.path,
    supplements: supplements.map(source => source.path), paperId: scientificInput.identity.paper_id, hostProfile },
  defaults: Object.fromEntries(['authorizationId', 'maxCalls', 'maxTotalCalls', 'sessionContext', 'includeRepairs', 'instructionProfile',
    'sourceLanguage', 'hostApiAuthorization', 'externalApiAuthorization', 'enrichmentPolicy']
    .filter(key => options[key] !== undefined).map(key => [key, options[key]])) });
  const marker = JSON.parse(await readFile(join(prepared.run_root, 'control', 'reading-intake.json')));
  const status = await simulatePreparse(marker, { language: options.sourceLanguage ?? 'en' });
  assert.equal(status.status, 'result-pending-verification', JSON.stringify(status));
  const target = { vaultRoot, runRoot: prepared.run_root, sessionID };
  const advanced = await runReadingIntake('next', target);
  assert.equal(advanced.status, 'verified', JSON.stringify(advanced));
  const claimed = await runReadingIntake('claim', target);
  return { ...options, intakeSessionID: sessionID, sourceLanguage: claimed.sourceLanguage,
    scientificInput: claimed.scientificInput, sciencePayloads: claimed.sciencePayloads };
}
