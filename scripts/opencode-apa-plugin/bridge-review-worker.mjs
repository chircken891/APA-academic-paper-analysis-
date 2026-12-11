import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, root, runRoot, run] = process.argv.slice(2);

async function main() {
  const workflow = file => import(pathToFileURL(join(root, 'scripts', 'v3', file)).href);
  if (mode === 'publication-reply') {
    const { isSingleReadingFirstPublicationReply } = await workflow('reading-first-publish.mjs');
    return { valid: isSingleReadingFirstPublicationReply(runRoot) };
  }
  const { captureCompletedReadingSessionPublicationSource } = await workflow('reading-session.mjs');
  const source = await captureCompletedReadingSessionPublicationSource({ runRoot, vaultRoot: root, run });
  const { inspectReadingFirstKnowledgeMergeCandidates, inspectReadingFirstPublicationSource } = await workflow('reading-first-runtime.mjs');
  let output;
  if (mode === 'knowledge') {
    const rows = await inspectReadingFirstKnowledgeMergeCandidates({ source, vaultRoot: root });
    output = { count: rows.length, comparisons: rows.slice(0, 4).map(row => ({
      ...row,
      candidate_definition: row.candidate_definition.join('\n').slice(0, 480),
      registered_definition: row.registered_definition.join('\n').slice(0, 480),
    })) };
  } else if (mode === 'resources') {
    const data = await inspectReadingFirstPublicationSource(source);
    const locations = data.recipe.binding.configured_setup.source_locations;
    const originals = locations.map(({ path, vault_path, sha256, byte_length }) => ({ path: vault_path, source_path: path, sha256, byte_length }));
    const manifest = data.results_resource_manifest;
    const figures = (manifest?.resources ?? []).map(row => manifest.resource_repair?.resources.find(replacement => replacement.id === row.id) ?? row)
      .map(({ path, source_path, sha256, byte_length }) => ({ path, source_path, sha256, byte_length }));
    output = { resources: [...originals, ...figures], basis: {
      recipe_fingerprint: data.recipe.recipe_fingerprint,
      candidate_fingerprint: data.candidate.presentation_fingerprint,
      reading_review_fingerprint: data.reading_review_fingerprint,
    } };
  } else {
    throw new Error('APA_OPENCODE_REVIEW_COMMAND_INVALID');
  }
  return output;
}

try {
  process.stdout.write(JSON.stringify(await main()));
} catch (error) {
  process.stderr.write(String(error.code ?? error.message) + '\n');
  process.exitCode = 1;
}
