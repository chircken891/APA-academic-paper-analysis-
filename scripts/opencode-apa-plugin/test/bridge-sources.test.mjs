import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { discoverSources, groupSources, inspectSources, readingDirectoryInputs } from '../bridge-sources.mjs';
import { readingIntent } from '../session.mjs';

const sourceCLI = fileURLToPath(new URL('../../v3/reading-intake-sources-cli.mjs', import.meta.url));
function coreRunner([, command, ...args], { input }) {
  return JSON.parse(execFileSync(process.execPath, [sourceCLI, command, ...args], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
  }));
}

test('OpenCode takes quoted and unquoted Clippings directory inputs from a reading activation', () => {
  const absolute = String.raw`X:\合成测试库\Clippings\中文 空格`;
  const driveRoot = String.raw`D:\Clippings\子目录`;
  assert.deepEqual(readingDirectoryInputs(`请用 APA 阅读 “${absolute}”`), [absolute]);
  assert.deepEqual(readingDirectoryInputs(`请用 APA 阅读 ${driveRoot}`), [driveRoot]);
  assert.deepEqual(readingDirectoryInputs('请用 APA 阅读 “/Clippings/测试”'), ['/Clippings/测试']);
  assert.deepEqual(readingDirectoryInputs('请用 APA 阅读 "E:\\库外\\资料"'), ['E:\\库外\\资料']);
  assert.deepEqual(readingDirectoryInputs('请用 APA 阅读 https://example.invalid/Clippings/'), []);
  assert.deepEqual(readingIntent({ text: `请用 APA 阅读 "${absolute}"` }).sourceInputs, [absolute]);
  assert.equal(readingIntent({ text: '请用 APA 阅读 Clippings' }).natural, true);
  assert.deepEqual(readingIntent({ text: '请用 APA 阅读 "Clippings/a b.pdf"' }).sourceInputs, ['Clippings/a b.pdf']);
});

test('OpenCode pages an isolated directory and groups 16 files into 8 papers through the core', async t => {
  try {
    await access(sourceCLI);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('Requires the APA checkout with its intake CLI.');
    throw error;
  }
  let python;
  try {
    python = execFileSync(process.env.APA_TEST_PYTHON ?? 'python', ['-X', 'utf8', '-c', 'import fitz,sys; print(sys.executable)'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return t.skip('PyMuPDF not available');
  }
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'apa-plugin-sources-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true });
  });
  await mkdir(join(root, 'config'));
  const directory = join(root, 'Clippings', '分组 目录');
  await mkdir(directory, { recursive: true });
  await writeFile(join(root, 'config', 'apa.local.json'), JSON.stringify({ parser: { runtime_home: root, python } }));
  execFileSync(python, ['-X', 'utf8', '-c', `
import fitz, os, sys
for group in range(1, 9):
    for suffix in ["main", "supplement"]:
        pdf = fitz.open()
        title = f"Study of otherwise unnamed rivers with registry {group:02}"
        head = ("Article " + title) if suffix == "main" else "Supplementary data"
        first = pdf.new_page(height=1550)
        first.insert_text((44, 72), head)
        if group == 1 and suffix == "main":
            first.insert_text((44, 100), chr(10).join(["background " * 6] * 58 + ["doi:10.1234/late.456"]))
        pdf.new_page().insert_text((44, 72), title)
        pdf.save(os.path.join(sys.argv[1], f"{group:02}-{suffix}.pdf"))
`, directory], { windowsHide: true });
  const binding = { ...readingIntent({ text: '请用 APA 阅读 "Clippings/分组 目录"' }) };
  assert.equal((await discoverSources(root, coreRunner, binding, { discoverOnly: true })).source_count, 16);
  assert.equal(binding.sourcePreviews, undefined);
  const groups = Array.from({ length: 8 }, (_, i) => ({ main: i * 2 + 1, supplements: [i * 2 + 2],
    identity: 'Study of otherwise unnamed rivers with registry ' + String(i + 1).padStart(2, '0') }));
  assert.equal((await groupSources(root, coreRunner, binding, groups)).status, 'inspect-sources');
  for (const offset of [0, 8]) {
    const first = await inspectSources(root, {}, binding, offset);
    assert.equal(first.first_page_extractions, 8);
    assert.deepEqual(first.sources.map(row => row.index), Array.from({ length: 8 }, (_, i) => offset + i + 1));
    assert.equal((await inspectSources(root, {}, binding, offset)).first_page_extractions, 0);
  }
  assert.match(binding.sourcePreviews[1].header.slice(3500), /10\.1234\/late\.456/);
  groups[0].doi = '10.1234/late.456';
  const pending = await groupSources(root, coreRunner, binding, groups);
  assert.equal(pending.status, 'await-source-grouping');
  assert.equal(pending.mode, 'pending');
  assert.equal(pending.counts.pending_groups, 8);
  assert.equal(pending.counts.undecided, 16);
  const legacy = structuredClone(binding);
  legacy.intakeScope.mode = 'single';
  legacy.intakeScope.counts.undecided = 0;
  for (const item of legacy.intakeScope.dispositions) item.status = 'grouped';
  const recovered = await discoverSources(root, coreRunner, legacy, { discoverOnly: true });
  assert.equal(recovered.mode, 'pending');
  assert.equal(recovered.counts.undecided, 16);
  const old = binding.sourcePreviews[1];
  old.header = old.pages[0].text = old.header.slice(0, 3500);
  delete old.doi;
  for (const offset of [0, 8]) {
    const next = await inspectSources(root, {}, binding, offset, false, 2);
    assert.equal(next.page_extractions, 8);
    assert.equal(next.first_page_extractions, 0);
  }
  const grouped = await groupSources(root, coreRunner, binding, groups);
  assert.equal(grouped.status, 'grouped');
  assert.equal(grouped.mode, 'batch');
  assert.equal(grouped.next_operation, 'batch-prepare');
  assert.equal(binding.papers[0].doi, '10.1234/late.456');
  assert.equal(grouped.paper_count, 8);
  assert.equal(binding.papers.length, 8);
  assert.ok(binding.papers.every(row => row.supplements.length === 1 && row.groupingHashes.length === 2));
});
