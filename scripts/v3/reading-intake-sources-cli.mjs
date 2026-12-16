import { discoverReadingIntakeSources, resolveReadingIntakeScope } from './reading-intake-sources.mjs';

try {
  const [command, flag, vaultRoot, ...unexpected] = process.argv.slice(2);
  const run = { discover: discoverReadingIntakeSources, resolve: resolveReadingIntakeScope }[command];
  if (typeof run !== 'function' || !['discover', 'resolve'].includes(command) || flag !== '--root' || !vaultRoot || unexpected.length) {
    throw Object.assign(new Error('READING_INTAKE_CLI_ARGUMENT_INVALID'), { code: 'READING_INTAKE_CLI_ARGUMENT_INVALID' });
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  process.stdout.write(JSON.stringify(await run({ ...input, vaultRoot })) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ code: error.code ?? 'READING_INTAKE_CLI_FAILED', message: error.message, details: error.details }) + '\n');
  process.exitCode = 1;
}
