import { randomUUID } from 'node:crypto';
import { ISampleRunResponse, SupportedLanguage, Verdict, Verdicts } from '@entropy-oj/shared';
import { redisClient } from '../../config/redis';

interface SampleHintContext {
  problemId: string;
  code: string;
  language: SupportedLanguage;
  verdict: Verdict;
  compileOutput?: string;
  publicFailure?: string;
}

export async function saveSampleHint(userId: string, problemId: string, code: string, language: SupportedLanguage, run: ISampleRunResponse) {
  if (run.verdict === Verdicts.ACCEPTED || run.verdict === Verdicts.INTERNAL_ERROR || run.verdict === Verdicts.PENDING) return;
  const failed = run.sampleResults.find(item => !item.passed);
  const context: SampleHintContext = {
    problemId, code, language, verdict: run.verdict,
    compileOutput: (run.compileOutput || failed?.error)?.slice(0, 4000),
    publicFailure: failed && JSON.stringify({
      sample: failed.caseIndex,
      input: failed.input.slice(0, 2000),
      expected: failed.expectedOutput.slice(0, 2000),
      received: failed.actualOutput.slice(0, 2000),
    }),
  };
  const id = randomUUID();
  await redisClient.set(`hint:sample:${userId}:${id}`, JSON.stringify(context), 'EX', 900);
  return id;
}

export async function getSampleHint(userId: string, id: string): Promise<SampleHintContext | null> {
  const value = await redisClient.get(`hint:sample:${userId}:${id}`);
  return value ? JSON.parse(value) : null;
}

