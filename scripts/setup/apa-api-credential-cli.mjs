import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { inspectManagedOpenCodeGoCredential, storeManagedOpenCodeGoCredential } from '../lib/apa-api-credential.mjs';

try {
  const [command, option, repoRoot, ...rest] = process.argv.slice(2);
  const replace = command === 'store' && rest.length === 1 && rest[0] === '--replace';
  if (!['inspect', 'store'].includes(command) || option !== '--repo-root' || !isAbsolute(repoRoot ?? '') || rest.length && !replace) {
    throw new Error('APA_API_CREDENTIAL_USAGE');
  }
  const result = command === 'inspect'
    ? inspectManagedOpenCodeGoCredential({ repoRoot })
    : storeManagedOpenCodeGoCredential({ repoRoot, replace, key: readFileSync(0, 'utf8').trim() });
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const code = error.code || error.message;
  process.stderr.write((/^APA_API_CREDENTIAL_[A-Z_]+$/.test(code) ? code : 'APA_API_CREDENTIAL_STORAGE_FAILED') + '\n');
  process.exitCode = 1;
}
