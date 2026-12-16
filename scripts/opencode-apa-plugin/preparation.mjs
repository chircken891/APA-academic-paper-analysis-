import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./preparation-worker.mjs', import.meta.url));

// This adapter resumes the original preparation job for existing sessions. The
// session bridge routes new preparation through the core reading intake CLI.
export function createPreparation({ directory, runNode }) {
  return {
    async prepare(binding, { budget, runId, host }) {
      if (binding.intakeProfile) {
        throw Object.assign(new Error('APA_OPENCODE_INTAKE_LEGACY_MISMATCH'), { code: 'APA_OPENCODE_INTAKE_LEGACY_MISMATCH' });
      }
      const languageReply = binding.admittedMessages?.findLast(({ text }) => /^原文语言[：:]\s*(英语|中文|en|zh-CN)$/u.test(text));
      const language = languageReply && {
        source: languageReply.messageID, value: /(?:英语|en)$/u.test(languageReply.text) ? 'en' : 'zh-CN',
      };
      const request = {
        runId, sessionID: binding.sessionID, activationMessageID: binding.activationMessageID,
        paths: binding.sourcePaths, authorized: Boolean(budget?.authorizationId && budget?.maxTotalCalls),
        authorizationId: budget?.authorizationId, hostProfile: host?.hostProfile, language,
        codeRoot: binding.batchMemberCodeRoot, firstPageHint: binding.sourceGrouping?.language_hint, frozenLanguage: binding.batchMemberSourceLanguage,
        configurationFingerprint: binding.batchMemberConfigurationFingerprint,
      };
      return runNode([worker, 'prepare', directory], { input: request, cwd: directory });
    },
  };
}
