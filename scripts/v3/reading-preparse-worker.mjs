import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPreparseContext, runPreparseWorker } from './reading-preparse.mjs';
import { verifyReadingRuntimeSnapshot } from './reading-runtime-snapshot.mjs';

try {
  const [repoRoot, runId, requestedAttempt] = process.argv.slice(2);
  const { marker, reference } = await readPreparseContext({ repoRoot, runId });
  if (marker.code_root !== resolve(fileURLToPath(new URL('../../', import.meta.url)))) {
    throw new Error('READING_PREPARSE_WRONG_WORKER_SNAPSHOT');
  }
  verifyReadingRuntimeSnapshot({ manifest: reference.manifest, repoRoot, runRoot: marker.run_root });
  await runPreparseWorker(marker, Number(requestedAttempt));
} catch (error) {
  process.stderr.write(String(error.code ?? error.message) + '\n');
  process.exitCode = 1;
}
