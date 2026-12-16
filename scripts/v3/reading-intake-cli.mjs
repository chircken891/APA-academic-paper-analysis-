import { readFile } from 'node:fs/promises';
import { runReadingIntake } from './reading-intake.mjs';

try {
  const [action, flag, vaultRoot, option, path, ...extra] = process.argv.slice(2);
  if (!['--vault-root','--root'].includes(flag) || !vaultRoot || option && (option !== '--input' || !path) || extra.length) {
    throw Object.assign(new Error('READING_INTAKE_ARGUMENT_INVALID'), { code: 'READING_INTAKE_ARGUMENT_INVALID' });
  }
  const parts = [];
  if (!path || path === '-') for await (const part of process.stdin) parts.push(part);
  const input = JSON.parse(parts.length ? Buffer.concat(parts) : await readFile(path));
  process.stdout.write(JSON.stringify(await runReadingIntake(action, { ...input, vaultRoot })) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ code: error.code ?? 'READING_INTAKE_FAILED', message: error.message, details: error.details }) + '\n');
  process.exitCode = 1;
}
