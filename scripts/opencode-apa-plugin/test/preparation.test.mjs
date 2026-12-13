import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parserLanguage, resolveMainLanguage } from '../preparation-worker.mjs';
import { createPreparation } from '../preparation.mjs';

const english = 'The blue group was observed for three days and the grey group for four. We compared the measurements from these two groups.';

import { pdf } from './synthetic-pdf.mjs';
function runNode(args, { input, cwd }) {
  return new Promise((yes,no) => {
    const process_ = spawn(process.execPath, args, { cwd, windowsHide: true });
    let out = '', err = '';
    process_.stdout.on('data', part => { out += part; });
    process_.stderr.on('data', part => { err += part; });
    process_.once('error', no);
    process_.once('close', code => { if (code) no(new Error(err)); else { try { yes(JSON.parse(out)); } catch (e) { no(e); } } });
    process_.stdin.end(JSON.stringify(input));
  });
}
test('解析产物的语种判定保留无法确定的结果', () => {
  const classify = text => parserLanguage([{ type: 'text', text }]);
  assert.equal(classify(english), 'en');
  assert.equal(classify('研究比较两个组的观测值，并在相同条件下记录两组的样本数。结果显示两组的样本数有所不同。'), 'zh-CN');
  assert.equal(classify('Abbildung eins zeigt zwei Gruppen.'), null);
  assert.equal(classify('目次と図表を比較しました。'), null);
});
test('only formal main-paper language is decisive, a bilingual header remains a clue', () => {
  const zh = '研究比较两个组的观测值，并在相同条件下记录两组的样本数。结果显示两组的样本数有所不同。';
  const header = parserLanguage([{type:'text',text:zh + english.repeat(2)}]);
  assert.equal(header, null);
  const [article, supplement] = [english, zh].map(text => parserLanguage([{type:'text',text}]));
  assert.equal(resolveMainLanguage({language:article, firstPageHint:supplement}).sourceLanguage,'en');
  assert.throws(() => resolveMainLanguage({language:article, frozenLanguage:'zh-CN'}), {code:'APA_BATCH_SOURCE_LANGUAGE_CONFLICT'});
  assert.equal(resolveMainLanguage({language:null, firstPageHint:'zh-CN'}).status,'source-language-required');
  assert.equal(resolveMainLanguage({language:null, confirmedLanguage:'zh-CN'}).sourceLanguage,'zh-CN');
});

test('准备查询、同一解析任务恢复及已登记数据交接', {skip: !process.env.APA_PREPARATION_TEST_CHECKOUT}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'APA 中文 空格 '));
  const realParser = process.env.APA_REAL_MINERU_PILOT === '1';
  const sourceRoot = resolve(process.env.APA_PREPARATION_TEST_CHECKOUT);
  // The selected machine runtime is used only for the opt-in real parser case.
  const fixture = (file, text) => writeFile(join(root,'scripts',file),text);
  for (const name of ['Clippings','scripts/v3','scripts/lib','config']) await mkdir(join(root,name), {recursive:true});
  for (const file of ['v3/reading-source-policy.mjs','v3/reading-first-runtime.mjs','apa-model-policy.mjs','lib/apa-config.mjs',
    ...(realParser ? ['v3/phase21-runner.mjs','lib/mineru-runtime.mjs'] : [])])
    await fixture(file, 'export * from '+JSON.stringify(pathToFileURL(join(sourceRoot,'scripts',file)).href));
  await fixture('v3/reading-session-cli.mjs','');
  const runtime = realParser ? resolve(sourceRoot,JSON.parse(await readFile(join(sourceRoot,'config','apa.local.json'),'utf8')).parser.runtime_home) : join(root,'fixture-runtime');
  if (!realParser) {
    const bin = join(runtime,'venv',process.platform === 'win32'?'Scripts':'bin');
    await mkdir(bin,{recursive:true});
    await writeFile(join(bin,process.platform === 'win32'?'python.exe':'python'),'fixture');
    await writeFile(join(runtime,'config.yaml'),'fixture');
  }
  // The isolated profile contains no personal role mapping, API or writing paths.
  const testConfig = {schema_version:'apa-local-config-1.0', models:{science:{mode:'follow-main'},roles:{}},
    paths:{runs:'runs',parse:'parsed',candidates:'candidates'}, parser:{runtime_home:runtime},
    reading:{presentation_mode:'reading-editor'}, writing_skills:{}};
  for (const role of ['english-writer','chinese-writer','translation','reading-editor','independent-verifier']) testConfig.models.roles[role]={mode:'follow-main'};
  for (const name of ['nature-shared','nature-writing','nature-polishing','humanizer','humanizer-zh','stss']) testConfig.writing_skills[name]={enabled:false};
  await writeFile(join(root,'config','apa.local.json'),JSON.stringify(testConfig));
  if (!realParser) {
    await fixture('lib/mineru-runtime.mjs','export async function checkMineruRuntime(){return {ok:true,version:"fixture",configVersion:"fixture"}}');
    await fixture('v3/phase21-runner.mjs',[
      'import {mkdir,writeFile} from "node:fs/promises";import {join} from "node:path";import {createHash} from "node:crypto";',
      'export function createCurrentMineruBaselinePort(){return {async run(p){const text='+JSON.stringify(JSON.stringify([{type:'text',text:english}]))+';',
      'await mkdir(p.allowed_output_root,{recursive:true});await writeFile(join(p.allowed_output_root,"content_list.json"),text,{flag:"wx"});',
      'return {output_inventory:[{path:"content_list.json",sha256:"sha256:"+createHash("sha256").update(text).digest("hex")}]}}}}',
    ].join('\n'));
  }
  const source = join(root,'Clippings','示例 A.pdf');
  const bytes = pdf();
  await writeFile(source,bytes);
  const binding = {sessionID:'original',activationMessageID:'accepted',sourcePaths:[source]};
  const opts = {runId:'isolated-test',budget:{authorizationId:'fixture-approval',maxTotalCalls:14}};
  const call = (binding_, opts_) => createPreparation({directory:root,runNode}).prepare(binding_,opts_);
  assert.equal((await call(binding,{...opts,budget:null})).status,'await-budget');
  const job = join(root,'.tmp','opencode-apa-prepare','isolated-test');
  let state = await call(binding,opts);
  await assert.rejects(call({...binding,sessionID:'other'},opts),/ASSOCIATION_CONFLICT/);
  const end = Date.now() + (realParser ? 600000 : 20000);
  while (state.status === 'await-parse' && Date.now()<end) {await delay(realParser?1000:100); state=await call(binding,opts);}
  assert.equal(state.status,'ready',JSON.stringify({state,root}));
  assert.equal(state.sourceLanguage,'en');
  assert.equal(state.scientificInput.identity.paper_id,'pap_'+createHash('sha256').update(bytes).digest('hex').slice(0,32));
  assert.equal(state.scientificInput.sources[0].path,source);
  assert.ok((await readdir(job)).includes('paper-parser-receipt.json'));
  assert.equal((await readFile(source)).equals(bytes),true);
  assert.equal(basename(state.sciencePayloads.results.parser_files[0]),'content_list.json');
  assert.deepEqual(state.sciencePayloads.interpretation.parser_files, state.sciencePayloads.results.parser_files);
  assert.equal(state.sciencePayloads.interpretation.visual_source_ids, undefined);
  assert.deepEqual(await call(binding,opts),state);
  if (realParser) t.diagnostic('已保留独立解析回执 '+job);
  else await rm(root,{force:true,recursive:true});
});
