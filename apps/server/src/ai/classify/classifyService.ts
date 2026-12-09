import { z } from 'zod';
import mongoose from 'mongoose';
import { IApproachClassification, IClassifyJobPayload } from '@entropy-oj/shared';
import { env } from '../../config/env';
import { Solution } from '../../models/Solution';
import { getProvider, AIProvider, ChatMessage } from '../providers';
import { parseAIJson } from '../jsonRepair';

const field = z.string().trim().min(1);
const classificationSchema = z.object({
  approach: field,
  timeComplexity: field,
  spaceComplexity: field,
  relatedProblemCode: field.toLowerCase().optional(),
});

export class ClassifyService {
  async classifySubmission(
    payload: IClassifyJobPayload,
    customProvider?: AIProvider
  ): Promise<IApproachClassification | null> {
    // 1. Check Feature Flag
    if (!env.FEATURE_AI_CLASSIFY) {
      return null;
    }

    const systemPrompt = `You are an expert algorithm analysis engine for a competitive programming platform.
Your task is to analyze an Accepted solution and determine:
1. The primary algorithmic pattern/paradigm used (e.g. "Two Pointers", "Sliding Window", "Monotonic Stack", "Dynamic Programming", "Breadth-First Search", "Hash Map / Frequency Counting", "Binary Search").
2. The Big-O Time Complexity (e.g. "O(N)", "O(N log N)", "O(N * M)").
3. The Auxiliary Space Complexity (e.g. "O(1)", "O(N)", "O(K)").

You MUST return ONLY a JSON object with this exact schema:
{
  "approach": "Primary algorithmic pattern name",
  "timeComplexity": "O(...)",
  "spaceComplexity": "O(...)"
}

CRITICAL RULES:
- Output ONLY valid JSON matching the schema.
- Do NOT output markdown fences, thoughts, or extra commentary.
- Be precise and concise.`;

    const userPrompt = `Problem Name: ${payload.problemName}
Problem Statement:
${payload.problemStatement}

Language: ${payload.language}
Accepted Code:
${payload.code}

Please classify the approach and complexity in JSON format.`;

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];

    let classification: IApproachClassification | null = null;

    const providers = customProvider ? [customProvider] : [getProvider('groq'), getProvider('openrouter')];
    for (const provider of providers) {
      try {
        const result = await provider.chatCompletion({
          model: '',
          messages,
          temperature: 0.1,
          maxTokens: 500,
          responseFormat: 'json',
        });
        classification = classificationSchema.parse(parseAIJson(result.content));
        break;
      } catch (err) {
        console.warn('[ClassifyService] Provider failed:', provider.name, err instanceof Error ? err.message : err);
      }
    }
    if (!classification) return null;

    // Save directly to MongoDB Solution document if valid ObjectId
    if (mongoose.Types.ObjectId.isValid(payload.submissionId)) {
      try {
        await Solution.findByIdAndUpdate(payload.submissionId, {
          $set: { classification: { ...classification, source: 'ai' } },
        });
      } catch (dbErr: any) {
        console.warn('[ClassifyService] DB update failed:', dbErr.message);
      }
    }

    console.log(`[ClassifyService] Classified submission ${payload.submissionId} -> [${classification.approach}] ${classification.timeComplexity}`);
    return classification;
  }
}

export const classifyService = new ClassifyService();
