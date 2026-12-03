import { strict as assert } from 'node:assert';
import test from 'node:test';
import { encodeObsidianLinkComponent } from '../../scripts/lib/obsidian-link.mjs';

test('Obsidian Markdown components keep resolvable punctuation and escape link delimiters', () => {
  const encoded = encodeObsidianLinkComponent('论文, +(A&B) #? @;=$/part: 50%');
  assert.equal(encoded, '%E8%AE%BA%E6%96%87,%20+%28A&B%29%20%23%3F%20@;=$/part:%2050%25');
  assert.equal(decodeURI(encoded), '论文, +(A&B) %23%3F @;=$/part: 50%');
});
