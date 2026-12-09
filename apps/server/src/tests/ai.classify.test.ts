process.env.NODE_ENV = 'test';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { ClassifyService } from '../ai/classify/classifyService';
import { Solution, savedClassification } from '../models/Solution';
import { getProvider, AIProvider, ChatCompletionParams, ChatCompletionResult } from '../ai/providers';

class MockClassifierProvider implements AIProvider {
  readonly name = 'mock-classifier';

  async chatCompletion(_params: ChatCompletionParams): Promise<ChatCompletionResult> {
    const sample = {
      approach: 'Hash Map Frequency Counting',
      timeComplexity: 'O(N)',
      spaceComplexity: 'O(N)',
      relatedProblemCode: 'two-sum-ii',
    };

    return {
      content: JSON.stringify(sample),
      provider: this.name,
      model: 'openrouter/mock-free',
    };
  }
}

describe('Post-AC Approach & Complexity Classifier Tests', () => {
  it('should parse approach classification JSON and structure properly', async () => {
    const classifyService = new ClassifyService();
    const mockProvider = new MockClassifierProvider();

    const result = await classifyService.classifySubmission(
      {
        submissionId: 'mock-sub-id',
        problemId: 'mock-prob-id',
        problemName: 'Two Sum',
        problemStatement: 'Find pair',
        code: 'seen = {}; return [seen[diff], i]',
        language: 'python',
      },
      mockProvider
    );

    assert.ok(result);
    assert.strictEqual(result?.approach, 'Hash Map Frequency Counting');
    assert.strictEqual(result?.timeComplexity, 'O(N)');
    assert.strictEqual(result?.spaceComplexity, 'O(N)');
    assert.strictEqual(result?.relatedProblemCode, 'two-sum-ii');
  });

  it('should gracefully handle malformed AI response without throwing', async () => {
    const classifyService = new ClassifyService();
    const badProvider: AIProvider = {
      name: 'bad-provider',
      async chatCompletion() {
        return {
          content: 'This is not json!',
          provider: 'bad-provider',
          model: 'mock',
        };
      },
    };

    const result = await classifyService.classifySubmission(
      {
        submissionId: 'mock-sub-id',
        problemId: 'mock-prob-id',
        problemName: 'Two Sum',
        problemStatement: 'Find pair',
        code: 'seen = {}',
        language: 'python',
      },
      badProvider
    );

    assert.strictEqual(result, null);
  });

  it('skips the database on provider failure and persists a complete result on retry', async (t) => {
    const payload = {
      submissionId: '507f1f77bcf86cd799439011', problemId: 'fixture', problemName: 'Two Sum',
      problemStatement: 'Find two indices.', code: 'print(0, 1)', language: 'python' as const,
    };
    const writes = t.mock.method(Solution, 'findByIdAndUpdate', async () => null);
    t.mock.method(getProvider('groq'), 'chatCompletion', async () => ({
      content: '{"approach":"Two Pointers","timeComplexity":"O(N)"}',
    }));
    const fallback = t.mock.method(getProvider('openrouter'), 'chatCompletion', async () => {
      throw new Error('Provider unavailable');
    });
    const service = new ClassifyService();
    assert.strictEqual(await service.classifySubmission(payload), null);
    assert.strictEqual(writes.mock.callCount(), 0);

    const answer = { approach: 'Two Pointers', timeComplexity: 'O(N)', spaceComplexity: 'O(1)' };
    fallback.mock.mockImplementation(async () => ({
      content: JSON.stringify(answer), provider: 'openrouter', model: 'fixture',
    }));
    assert.deepStrictEqual(await service.classifySubmission(payload), answer);
    assert.strictEqual(writes.mock.callCount(), 1);
    assert.deepStrictEqual(writes.mock.calls[0].arguments, [
      payload.submissionId, { $set: { classification: { ...answer, source: 'ai' } } },
    ]);
  });

  it('rechecks possible legacy guesses and keeps distinguishable historical AI results', () => {
    const guess = { approach: 'Two Pointers', timeComplexity: 'O(N)', spaceComplexity: 'O(1)' };
    assert.strictEqual(savedClassification(guess), undefined);
    const confirmed = { ...guess, source: 'ai' as const };
    assert.strictEqual(savedClassification(confirmed), confirmed);
    const olderAI = { ...guess, approach: 'Sorting' };
    assert.strictEqual(savedClassification(olderAI), olderAI);
  });
});
