import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { APA_EXTERNAL_API_OPTION, loadApaConfig, inspectApaConfig, applyApaConfigOperation, exportApaConfig, loadHostProfile, loadIssueLedger } from './lib/apa-config.mjs';
import { loadExternalApiCapabilities } from './lib/apa-api-capabilities.mjs';
import { checkPageGate } from './lib/apa-setup-issues.mjs';
import { hostRoleModelIdentifier } from './lib/apa-host-role-model.mjs';

function options(argv) {
  let [command, ...rest] = argv;
  if (!['inspect', 'page', 'apply', 'export'].includes(command)) throw new Error('Usage: apa-setup inspect|page|apply|export [--repo-root path] [--file path] [--output path] [--overwrite] [--host-profile path] [--ledger path] [--host-api provider] [--external-api opencode-go --external-api-capabilities path]');
  const result = { command, repoRoot: process.cwd(), overwrite: rest.includes('--overwrite') };
  if (rest.filter(item => item === '--overwrite').length > 1) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  rest = rest.filter(item => item !== '--overwrite');
  for (let index = 0; index < rest.length; index += 2) {
    const key = { '--repo-root': 'repoRoot', '--file': 'file', '--output': 'output', '--capability': 'capability', '--host-profile': 'hostProfile', '--ledger': 'ledger', '--host-api': 'hostApiProvider', '--external-api': 'externalApi', '--external-api-capabilities': 'externalApiCapabilities' }[rest[index]];
    if (!key || !rest[index + 1] || rest[index + 1].startsWith('--') || result[key] && key !== 'repoRoot') throw new Error('APA_SETUP_ARGUMENT_INVALID');
    result[key] = rest[index + 1];
  }
  if (result.file && command !== 'apply' || result.output && !['page', 'export'].includes(command)) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  // Replacing an existing backup needs the user's answer, passed explicitly.
  if (result.overwrite && (command !== 'export' || !result.output)) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  if (result.hostProfile && !['inspect', 'page'].includes(command)) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  if (result.ledger && (command !== 'page' || !result.hostProfile)) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  if (result.hostApiProvider && (command !== 'page' || !hostRoleModelIdentifier(result.hostApiProvider))) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  if (result.externalApi && (command !== 'page' || result.externalApi !== APA_EXTERNAL_API_OPTION.provider)) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  if (result.externalApiCapabilities && !result.externalApi) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  if (result.capability && (command !== 'inspect' || !['query', 'reading'].includes(result.capability))) throw new Error('APA_SETUP_ARGUMENT_INVALID');
  result.repoRoot = path.resolve(result.repoRoot);
  return result;
}

try {
  const args = options(process.argv.slice(2));
  let result;
  const hostProfile = args.hostProfile ? loadHostProfile(path.resolve(args.hostProfile)) : undefined;
  if (args.command === 'inspect') result = inspectApaConfig({ ...args, hostProfile });
  if (args.command === 'apply') {
    const raw = fs.readFileSync(args.file ? path.resolve(args.file) : 0, 'utf8');
    const operation = JSON.parse(raw);
    result = applyApaConfigOperation({ repoRoot: args.repoRoot, operation });
  }
  if (args.command === 'export') {
    result = exportApaConfig(loadApaConfig(args).config);
    if (args.output) {
      const output = path.resolve(args.output);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      const replaced = fs.existsSync(output);
      if (replaced && !args.overwrite) throw new Error(`APA_SETUP_EXPORT_EXISTS: ${output}`);
      fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, { flag: args.overwrite ? 'w' : 'wx' });
      result = { output, replaced };
    }
  }
  if (args.command === 'page') {
    const taskRoot = path.resolve(args.repoRoot, '.tmp/apa-setup');
    const output = args.output ? path.resolve(args.output) : path.join(taskRoot, 'index.html');
    const relative = path.relative(taskRoot, output);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('APA_SETUP_OUTPUT_OUTSIDE_TASK');
    const snapshot = loadApaConfig(args);
    const inspection = inspectApaConfig({ ...args, hostProfile });
    if (hostProfile) {
      const profileSha256 = crypto.createHash('sha256').update(fs.readFileSync(path.resolve(args.hostProfile))).digest('hex');
      const gate = checkPageGate(inspection.setup_issues, { ledger: args.ledger ? loadIssueLedger(path.resolve(args.ledger)) : undefined, profileSha256 });
      if (!gate.ok) throw new Error(`${gate.code}: ${gate.pending.join(', ')}`);
    }
    const { renderApaSetupPage } = await import('./setup/apa-setup-page.mjs');
    const queryInspection = inspectApaConfig({ repoRoot: args.repoRoot, capability: 'query' });
    const externalApiCapabilities = args.externalApiCapabilities ? loadExternalApiCapabilities(path.resolve(args.externalApiCapabilities)) : undefined;
    const html = renderApaSetupPage({ snapshot, inspection, queryInspection, hostProfile, repoRoot: args.repoRoot, externalApiCapabilities, hostApiProvider: args.hostApiProvider });
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, html);
    result = { output, fingerprint: snapshot.fingerprint };
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (cause) {
  process.stderr.write(`${cause.message}\n`);
  process.exitCode = 1;
}
