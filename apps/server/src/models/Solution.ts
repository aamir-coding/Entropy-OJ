import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import { Verdict, Verdicts, SupportedLanguage, ALL_VERDICTS, IApproachClassification } from '@entropy-oj/shared';

export interface ISolutionDocument extends Document {
  user: Types.ObjectId;
  problem: Types.ObjectId;
  code: string;
  language: SupportedLanguage;
  verdict: Verdict;
  failure?: import('@entropy-oj/shared').FailureEvidence;
  compileOutput?: string;
  executionTime?: number;
  memoryUsed?: number;
  failedTestCaseNumber?: number;
  totalTestCases?: number;
  passedTestCases?: number;
  classification?: IApproachClassification & { source?: 'ai' };
  submittedAt: Date;
}

// Older records have no source marker. Only these exact triples could come from the old heuristic.
const legacyGuesses = [
  ['Direct Simulation / Iterative Search', 'O(N)', 'O(1)'],
  ['Hash Table / Frequency Map', 'O(N)', 'O(N)'],
  ['Stack / Monotonic LIFO', 'O(N)', 'O(N)'],
  ['Binary Search / Divide and Conquer', 'O(log N)', 'O(1)'],
  ['Sliding Window / Monotonic Deque', 'O(N)', 'O(K)'],
  ['Dynamic Programming', 'O(N)', 'O(N)'],
  ['Graph Traversal (BFS / DFS)', 'O(V + E)', 'O(V)'],
  ['Two Pointers', 'O(N)', 'O(1)'],
  ['Min-Heap / Priority Queue', 'O(N log K)', 'O(K)'],
  ['Backtracking / State-Space Search', 'O(N!)', 'O(N)'],
];

export function savedClassification(value: ISolutionDocument['classification']) {
  if (!value?.approach) return undefined;
  if (value.source === 'ai' || value.relatedProblemCode) return value;
  const possibleGuess = legacyGuesses.some(([approach, time, space]) =>
    value.approach === approach && value.timeComplexity === time && value.spaceComplexity === space
  );
  return possibleGuess ? undefined : value;
}

export const legacyGuessFilters = legacyGuesses.map(([approach, time, space]) => ({
  'classification.source': { $ne: 'ai' },
  'classification.relatedProblemCode': null,
  'classification.approach': approach,
  'classification.timeComplexity': time,
  'classification.spaceComplexity': space,
}));

const solutionSchema = new Schema<ISolutionDocument>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    problem: {
      type: Schema.Types.ObjectId,
      ref: 'Problem',
      required: true,
      index: true,
    },
    code: {
      type: String,
      required: true,
      maxlength: 65536,
    },
    language: {
      type: String,
      required: true,
      enum: ['cpp', 'python'],
    },
    verdict: {
      type: String,
      enum: ALL_VERDICTS as unknown as string[],
      default: Verdicts.PENDING,
      index: true,
    },
    failure: { type: Schema.Types.Mixed },
    compileOutput: {
      type: String,
      maxlength: 65536,
    },
    executionTime: {
      type: Number,
    },
    memoryUsed: {
      type: Number,
    },
    failedTestCaseNumber: {
      type: Number,
    },
    totalTestCases: {
      type: Number,
      default: 0,
    },
    passedTestCases: {
      type: Number,
      default: 0,
    },
    classification: {
      source: { type: String, enum: ['ai'] },
      approach: { type: String },
      timeComplexity: { type: String },
      spaceComplexity: { type: String },
      relatedProblemCode: { type: String },
    },
    submittedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    timestamps: false,
    versionKey: false,
  }
);

// Compound indexes for optimal query performance
solutionSchema.index({ user: 1, problem: 1 });
solutionSchema.index({ user: 1, verdict: 1 });
solutionSchema.index({ user: 1, submittedAt: -1 });
solutionSchema.index({ problem: 1, submittedAt: -1 });

export const Solution: Model<ISolutionDocument> = mongoose.model<ISolutionDocument>(
  'Solution',
  solutionSchema
);
