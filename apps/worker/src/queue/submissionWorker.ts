import { Worker, Job } from 'bullmq';
import mongoose, { Schema, Document } from 'mongoose';
import {
  JudgeJobPayload,
  customInputSchema,
  QueueConfig,
  Verdicts,
  ALL_VERDICTS,
  ALL_SUPPORTED_LANGUAGES,
  Verdict,
} from '@entropy-oj/shared';
import { redisConnectionOptions, redisClient } from '../config/redis';
import { evaluateSubmission, evaluateCustomRun, evaluateSampleRun, evaluateAdminValidation } from '../sandbox/evaluator';
import { env } from '../config/env';

interface ISolutionDoc extends Document {
  user: mongoose.Types.ObjectId;
  problem: mongoose.Types.ObjectId;
  code: string;
  language: string;
  verdict: Verdict;
  failure?: import('@entropy-oj/shared').FailureEvidence;
  compileOutput?: string;
  executionTime?: number;
  memoryUsed?: number;
  failedTestCaseNumber?: number;
  totalTestCases?: number;
  passedTestCases?: number;
  classification?: {
    approach?: string;
    timeComplexity?: string;
    spaceComplexity?: string;
    relatedProblemCode?: string;
    confidence?: number;
  };
  submittedAt: Date;
}

interface IProblemDoc extends Document {
  acceptedSubmissions: number;
  totalSubmissions: number;
}

interface ITestCaseDoc extends Document {
  problem: mongoose.Types.ObjectId;
  input: string;
  output: string;
  isSample: boolean;
  order: number;
}

// Typed Mongoose schemas for worker updates
const solutionSchema = new Schema<ISolutionDoc>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    problem: { type: Schema.Types.ObjectId, ref: 'Problem', required: true },
    code: { type: String, required: true },
    language: { type: String, enum: ALL_SUPPORTED_LANGUAGES, required: true },
    verdict: { type: String, enum: ALL_VERDICTS, default: Verdicts.PENDING },
    failure: { type: Schema.Types.Mixed },
    compileOutput: { type: String },
    executionTime: { type: Number },
    memoryUsed: { type: Number },
    failedTestCaseNumber: { type: Number },
    totalTestCases: { type: Number, default: 0 },
    passedTestCases: { type: Number, default: 0 },
    classification: {
      approach: { type: String },
      timeComplexity: { type: String },
      spaceComplexity: { type: String },
      relatedProblemCode: { type: String },
      confidence: { type: Number },
    },
    submittedAt: { type: Date, default: Date.now },
  },
  { strict: true, versionKey: false }
);

const testCaseSchema = new Schema<ITestCaseDoc>(
  {
    problem: { type: Schema.Types.ObjectId, ref: 'Problem', required: true },
    input: { type: String, default: '' },
    output: { type: String, default: '' },
    isSample: { type: Boolean, default: false },
    order: { type: Number, default: 1 },
  },
  { strict: true, versionKey: false }
);

testCaseSchema.index({ problem: 1, order: 1 });

const problemSchema = new Schema<IProblemDoc>(
  {
    acceptedSubmissions: { type: Number, default: 0 },
    totalSubmissions: { type: Number, default: 0 },
  },
  { strict: false, versionKey: false }
);

const SolutionModel = (mongoose.models.Solution as mongoose.Model<ISolutionDoc>) || mongoose.model<ISolutionDoc>('Solution', solutionSchema);
const TestCaseModel = (mongoose.models.TestCase as mongoose.Model<ITestCaseDoc>) || mongoose.model<ITestCaseDoc>('TestCase', testCaseSchema);
const ProblemModel = (mongoose.models.Problem as mongoose.Model<IProblemDoc>) || mongoose.model<IProblemDoc>('Problem', problemSchema);


export function createSubmissionWorker(): Worker<JudgeJobPayload> {
  const worker = new Worker<JudgeJobPayload>(
    QueueConfig.SUBMISSION_QUEUE_NAME,
    async (job: Job<JudgeJobPayload>) => {
      console.log(`\n[Worker] 📥 Processing Job ${job.id} - Submission ${job.data?.submissionId} (${job.data?.language})`);
      const startTime = Date.now();

      // Runtime payload validation (Issue H-1 & Critical 3)
      if (
        !job.data ||
        typeof job.data.submissionId !== 'string' ||
        !job.data.submissionId.trim() ||
        typeof job.data.problemId !== 'string' ||
        !job.data.problemId.trim() ||
        typeof job.data.code !== 'string' ||
        !ALL_SUPPORTED_LANGUAGES.includes(job.data.language as any)
      ) {
        console.error(`[Worker] ❌ Invalid or corrupt job payload for Job ${job.id}:`, job.data);
        if (
          job.data?.submissionId &&
          typeof job.data.submissionId === 'string' &&
          !job.data.isSampleRun &&
          !job.data.isAdminValidation &&
          mongoose.Types.ObjectId.isValid(job.data.submissionId)
        ) {
          await SolutionModel.findOneAndUpdate(
            { _id: job.data.submissionId, verdict: Verdicts.PENDING },
            {
              $set: {
                verdict: Verdicts.INTERNAL_ERROR,
                compileOutput: 'Invalid or corrupt job payload received by worker.',
              },
            }
          );
        }
        throw new Error(`Invalid job payload for Job ${job.id}`);
      }

      // Fast-path: Sample test runs do not require database Solution records or evaluation locks
      if (job.data.isSampleRun) {
        if (job.data.customInput !== undefined) {
          return evaluateCustomRun(job.data, customInputSchema.parse(job.data.customInput));
        }
        console.log(`[Worker] 🧪 Running sample cases for Problem ${job.data.problemId} (${job.data.language})`);
        const sampleCases = await TestCaseModel.find({ problem: job.data.problemId, isSample: true })
          .select('input output isSample order')
          .sort({ order: 1 })
          .lean();
        return await evaluateSampleRun(job.data, sampleCases);
      }

      // Fast-path: Admin model solution validation (all test cases)
      if (job.data.isAdminValidation) {
        console.log(`[Worker] 🔍 Validating model solution for Problem ${job.data.problemId} (${job.data.language})`);
        const allCases = await TestCaseModel.find({ problem: job.data.problemId })
          .select('input output isSample order')
          .sort({ order: 1 })
          .lean();
        return await evaluateAdminValidation(job.data, allCases);
      }

      const evalLockKey = `lock:evaluating:${job.data.submissionId}`;
      // Acquire Redis evaluation lease (300s) to prevent duplicate sandbox runs on stalled jobs (Critical 1)
      let leaseAcquired = false;
      const acquired = await redisClient.set(evalLockKey, String(job.id), 'EX', 300, 'NX');
      if (!acquired) {
        console.warn(`[Worker] Submission ${job.data.submissionId} is already actively being evaluated. Rescheduling job.`);
        throw new Error(`Lock collision: submission ${job.data.submissionId} is actively being evaluated`);
      }
      leaseAcquired = true;

      try {
        // Idempotency Check: Verify Solution exists and is in PENDING state
        const currentSolution = await SolutionModel.findById(job.data.submissionId);
        if (!currentSolution) {
          console.warn(`[Worker] Submission ${job.data.submissionId} not found in database.`);
          throw new Error(`Submission ${job.data.submissionId} not found in database`);
        }

        // If this job was already evaluated to completion, do not re-run (idempotency guard)
        if (currentSolution.verdict !== Verdicts.PENDING) {
          console.log(`[Worker] Submission ${job.data.submissionId} already resolved with verdict [${currentSolution.verdict}]. Skipping re-evaluation.`);
          return;
        }

        // Fetch test cases for this problem with lean projection
        const testCases = await TestCaseModel.find({ problem: job.data.problemId })
          .select('input output isSample order')
          .sort({ order: 1 })
          .lean();

        if (!testCases || testCases.length === 0) {
          console.warn(`[Worker] No test cases found for problem ${job.data.problemId}`);
          await SolutionModel.findOneAndUpdate(
            { _id: job.data.submissionId, verdict: Verdicts.PENDING },
            {
              $set: {
                verdict: Verdicts.INTERNAL_ERROR,
                compileOutput: 'No test cases found for this problem in database.',
              },
            }
          );
          return;
        }

        // Run sandboxed evaluation
        const result = await evaluateSubmission(job.data, testCases);

        const updateFields = {
          verdict: result.verdict,
          compileOutput: result.compileOutput,
          failure: result.failure,
          executionTime: result.executionTime,
          memoryUsed: result.memoryUsed,
          failedTestCaseNumber: result.failedTestCaseNumber,
          totalTestCases: result.totalTestCases,
          passedTestCases: result.passedTestCases,
        };

        // Atomic transition: Update Solution verdict + problem counter in session with fallback
        let session: mongoose.ClientSession | null = null;
        try {
          session = await mongoose.startSession();
          session.startTransaction();

          const updatedSolution = await SolutionModel.findOneAndUpdate(
            { _id: job.data.submissionId, verdict: Verdicts.PENDING },
            { $set: updateFields },
            { session, new: false }
          );

          if (result.verdict === Verdicts.ACCEPTED && updatedSolution && updatedSolution.verdict === Verdicts.PENDING) {
            // High 2: Conditionally increment acceptedSubmissions only if user hasn't previously solved this problem
            const userId = updatedSolution.user || job.data.userId;
            const alreadyAccepted = await SolutionModel.exists({
              user: userId,
              problem: updatedSolution.problem || job.data.problemId,
              verdict: Verdicts.ACCEPTED,
              _id: { $ne: updatedSolution._id },
            }).session(session);

            if (!alreadyAccepted) {
              await ProblemModel.findByIdAndUpdate(
                job.data.problemId,
                { $inc: { acceptedSubmissions: 1 } },
                { session }
              );
            }
          }

          await session.commitTransaction();
        } catch (txErr: any) {
          if (session) {
            try {
              await session.abortTransaction();
            } catch {}
          }
          if (
            txErr?.message?.includes('replica set') ||
            txErr?.message?.includes('transactions') ||
            txErr?.code === 20
          ) {
            // Standalone MongoDB fallback
            const updatedSolution = await SolutionModel.findOneAndUpdate(
              { _id: job.data.submissionId, verdict: Verdicts.PENDING },
              { $set: updateFields },
              { new: false }
            );

            if (result.verdict === Verdicts.ACCEPTED && updatedSolution && updatedSolution.verdict === Verdicts.PENDING) {
              // High 2: Check for existing accepted solution before incrementing
              const userId = updatedSolution.user || job.data.userId;
              const alreadyAccepted = await SolutionModel.exists({
                user: userId,
                problem: updatedSolution.problem || job.data.problemId,
                verdict: Verdicts.ACCEPTED,
                _id: { $ne: updatedSolution._id },
              });

              if (!alreadyAccepted) {
                await ProblemModel.findByIdAndUpdate(
                  job.data.problemId,
                  { $inc: { acceptedSubmissions: 1 } }
                );
              }
            }
          } else {
            throw txErr;
          }
        } finally {
          if (session) {
            await session.endSession();
          }
        }

        const duration = Date.now() - startTime;
        console.log(
          `[Worker] ✅ Finished Submission ${job.data.submissionId} -> Verdict: [${result.verdict}] ` +
            `(${result.passedTestCases}/${result.totalTestCases} passed, ` +
            `${result.executionTime}ms CPU, ${result.memoryUsed}KB RAM) [Job completed in ${duration}ms]`
        );
      } catch (error: any) {
        console.error(`[Worker] ❌ Unhandled worker error for submission ${job.data.submissionId} (Attempt ${job.attemptsMade + 1}):`, error);
        throw error;
      } finally {
        if (leaseAcquired) {
          await redisClient.del(evalLockKey).catch(() => {});
        }
      }
    },
    {
      connection: redisConnectionOptions,
      concurrency: env.WORKER_CONCURRENCY,
      lockDuration: 300000,       // 300s (5 min) — safety net; active lock renewal prevents actual expiry
      lockRenewTime: 15000,       // Renew the lock every 15s (aggressively keeps the lock alive)
      stalledInterval: 120000,    // Check for stalled jobs every 120s
      maxStalledCount: 1,         // Allow 1 stall before moving to failed (default: 1)
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 86400, count: 5000 },
    }
  );

  worker.on('ready', () => {
    console.log(`[Worker] 🚀 BullMQ Submission Worker ready (Concurrency: ${env.WORKER_CONCURRENCY}, lockDuration: 300s, lockRenew: 15s)`);
  });

  // Handle transient Redis connection drops without crashing Node runtime (Critical 1)
  worker.on('error', (err) => {
    console.error('[Worker] ⚠️ BullMQ Worker connection error:', err.message);
  });

  // Stalled job detection: log when BullMQ considers a job stalled
  worker.on('stalled', (jobId) => {
    console.warn(`[Worker] ⚠️ Job ${jobId} was stalled (exceeded lockDuration of 300s). BullMQ will re-queue it.`);
  });

  // DLQ / Final Failure Handler: Catch jobs that exhausted retries
  worker.on('failed', async (job, err) => {
    console.error(`[Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message);

    if (job && job.attemptsMade >= (job.opts?.attempts || QueueConfig.DEFAULT_JOB_ATTEMPTS)) {
      if (
        job.data?.isSampleRun ||
        job.data?.isAdminValidation ||
        !mongoose.Types.ObjectId.isValid(job.data?.submissionId)
      ) {
        return;
      }
      console.warn(`[Worker] Job ${job.id} exhausted all retries. Finalizing Solution to INTERNAL_ERROR.`);
      try {
        await SolutionModel.findOneAndUpdate(
          { _id: job.data.submissionId, verdict: Verdicts.PENDING },
          {
            $set: {
              verdict: Verdicts.INTERNAL_ERROR,
              compileOutput: `Job failed evaluation after ${job.attemptsMade} retry attempts: ${err.message}`,
            },
          }
        );
      } catch (dbErr: any) {
        console.error(`[Worker] Failed to write final DLQ status to database:`, dbErr.message);
      }
    }
  });

  return worker;
}
