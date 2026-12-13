import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const EVAL_RETENTION = 'reading-eval-retention-1.0';
const optIn = '- 本库启用 APA 新运行发布后 Eval 自动回收。';

// The local vault can suspend removal. It cannot upgrade a frozen preview or a legacy run.
export function evalRetentionPolicy(repoRoot) {
  const path = resolve(repoRoot, 'AGENTS.md');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const enabled = stat?.isFile() && stat.nlink === 1 && realpathSync(path) === join(realpathSync(repoRoot), 'AGENTS.md')
    && readFileSync(path, 'utf8').split(/\r?\n/u).includes(optIn);
  return { profile: EVAL_RETENTION, mode: enabled ? 'automatic' : 'preview' };
}

export function validatedEvalPolicy(policy) {
  if (policy === undefined) return;
  if (policy?.profile !== EVAL_RETENTION || !['automatic', 'preview'].includes(policy.mode)) {
    const code = 'READING_EVAL_RETENTION_POLICY_INVALID';
    throw Object.assign(new Error(code), { code });
  }
  return { profile: policy.profile, mode: policy.mode };
}
