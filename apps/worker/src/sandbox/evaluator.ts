import mongoose from 'mongoose';
import { ProcessSandbox } from './processRunner';
import {
  FailureEvidence,
  JudgeJobPayload,
  JudgeExecutionResult,
  ISampleRunResponse,
  ICustomRunResponse,
  ISampleCaseResult,
  IAdminValidateSolutionResponse,
  IAdminValidateTestCaseResult,
  Verdict,
  Verdicts,
  diffOutput,
} from '@entropy-oj/shared';

export interface ITestCaseModel {
  _id?: any;
  problem?: any;
  input: string;
  output: string;
  isSample?: boolean;
  order?: number;
}

export async function evaluateSubmission(
  job: JudgeJobPayload,
  testCases: ITestCaseModel[]
): Promise<JudgeExecutionResult> {
  const { submissionId, code, language, timeLimitMs, memoryLimitKb } = job;
  const sandbox = await ProcessSandbox.create();

  try {
    // 1. Prepare source code file
    await sandbox.prepareSourceFile(code, language);

    // 2. Compilation Step (Decision R4)
    const compileRes = await sandbox.compile(language, 10000);
    if (!compileRes.success) {
      return {
        submissionId,
        verdict: Verdicts.COMPILATION_ERROR,
        compileOutput: compileRes.compileOutput || 'Compilation failed with errors',
        executionTime: 0,
        memoryUsed: 0,
        totalTestCases: testCases.length,
        passedTestCases: 0,
      };
    }

    let maxTimeMs = 0;
    let maxMemoryKb = 0;
    let passedCount = 0;
    let sampleIndex = 0;

    // 3. Sequential Test Case Execution with Fail-Fast (Decision R1)
    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      const testCaseNumber = i + 1;
      if (tc.isSample) sampleIndex++;

      const runRes = await sandbox.runTestCase(
        tc.input,
        language,
        timeLimitMs,
        memoryLimitKb
      );

      const metrics = runRes.metrics;
      maxTimeMs = Math.max(maxTimeMs, metrics.cpuTimeMs);
      maxMemoryKb = Math.max(maxMemoryKb, metrics.maxRssKb);

      const failure = (verdict: Verdict): FailureEvidence => {
        if (!tc.isSample) return { caseKind: 'hidden' };
        return {
          caseKind: 'sample',
          sample: {
            caseIndex: sampleIndex,
            input: tc.input,
            expectedOutput: tc.output,
            actualOutput: runRes.actualOutput,
            executionTimeMs: metrics.cpuTimeMs,
            memoryUsedKb: metrics.maxRssKb,
            verdict,
            passed: false,
            error: runRes.stderr || undefined,
          },
        };
      };

      // Check Container OOM Kill (Docker killed container with exit 137 / SIGKILL)
      if (runRes.isOomKilled || metrics.exitCode === 137 || metrics.processExitStatus === 137) {
        return {
          submissionId,
          verdict: Verdicts.MEMORY_LIMIT_EXCEEDED,
          failure: failure(Verdicts.MEMORY_LIMIT_EXCEEDED),
          executionTime: maxTimeMs,
          memoryUsed: Math.max(maxMemoryKb, memoryLimitKb),
          failedTestCaseNumber: testCaseNumber,
          totalTestCases: testCases.length,
          passedTestCases: passedCount,
        };
      }

      // Check Time Limit Exceeded (Decision R3: CPU time, hard wall timeout, or sleeping code wall limit)
      if (
        runRes.timedOut ||
        metrics.cpuTimeMs > timeLimitMs ||
        metrics.wallTimeSec * 1000 > timeLimitMs * 1.5
      ) {
        return {
          submissionId,
          verdict: Verdicts.TIME_LIMIT_EXCEEDED,
          failure: failure(Verdicts.TIME_LIMIT_EXCEEDED),
          executionTime: Math.max(maxTimeMs, timeLimitMs),
          memoryUsed: maxMemoryKb,
          failedTestCaseNumber: testCaseNumber,
          totalTestCases: testCases.length,
          passedTestCases: passedCount,
        };
      }

      // Check Memory Limit Exceeded
      if (metrics.maxRssKb > memoryLimitKb) {
        return {
          submissionId,
          verdict: Verdicts.MEMORY_LIMIT_EXCEEDED,
          failure: failure(Verdicts.MEMORY_LIMIT_EXCEEDED),
          executionTime: maxTimeMs,
          memoryUsed: maxMemoryKb,
          failedTestCaseNumber: testCaseNumber,
          totalTestCases: testCases.length,
          passedTestCases: passedCount,
        };
      }

      // Check Runtime Error (non-zero process exit or abnormal signal)
      if (metrics.exitCode !== 0 || metrics.processExitStatus !== 0) {
        return {
          submissionId,
          verdict: Verdicts.RUNTIME_ERROR,
          failure: failure(Verdicts.RUNTIME_ERROR),
          executionTime: maxTimeMs,
          memoryUsed: maxMemoryKb,
          failedTestCaseNumber: testCaseNumber,
          totalTestCases: testCases.length,
          passedTestCases: passedCount,
        };
      }

      // Sentinel Check: If container produced no metrics, no output, and no exit status, treat as INTERNAL_ERROR
      if (
        metrics.wallTimeSec === 0 &&
        metrics.cpuTimeMs === 0 &&
        metrics.maxRssKb === 0 &&
        !runRes.actualOutput &&
        !runRes.stderr &&
        tc.output.trim().length > 0
      ) {
        return {
          submissionId,
          verdict: Verdicts.INTERNAL_ERROR,
          failure: failure(Verdicts.INTERNAL_ERROR),
          compileOutput: `Judge sandbox produced no execution metrics for test case ${testCaseNumber}.`,
          executionTime: 0,
          memoryUsed: 0,
          failedTestCaseNumber: testCaseNumber,
          totalTestCases: testCases.length,
          passedTestCases: passedCount,
        };
      }

      // Check Output Correctness with Whitespace-tolerant diff (Decision R2)
      const diff = diffOutput(runRes.actualOutput, tc.output);
      if (!diff.isMatch) {
        return {
          submissionId,
          verdict: Verdicts.WRONG_ANSWER,
          failure: failure(Verdicts.WRONG_ANSWER),
          executionTime: maxTimeMs,
          memoryUsed: maxMemoryKb,
          failedTestCaseNumber: testCaseNumber,
          totalTestCases: testCases.length,
          passedTestCases: passedCount,
        };
      }

      passedCount++;
    }

    // All test cases passed!
    return {
      submissionId,
      verdict: Verdicts.ACCEPTED,
      executionTime: maxTimeMs,
      memoryUsed: maxMemoryKb,
      totalTestCases: testCases.length,
      passedTestCases: passedCount,
    };
  } catch (error: any) {
    console.error(`[Evaluator] Error evaluating submission ${submissionId}:`, error);
    return {
      submissionId,
      verdict: Verdicts.INTERNAL_ERROR,
      compileOutput: `Internal judge execution error: ${error.message || 'Unknown failure'}`,
      executionTime: 0,
      memoryUsed: 0,
      totalTestCases: testCases.length,
      passedTestCases: 0,
    };
  } finally {
    await sandbox.cleanup();
  }
}

export async function evaluateCustomRun(job: JudgeJobPayload, input: string): Promise<ICustomRunResponse> {
  const sandbox = await ProcessSandbox.create();
  try {
    await sandbox.prepareSourceFile(job.code, job.language);
    const compilation = await sandbox.compile(job.language, 10000);
    if (!compilation.success) {
      return { kind: 'custom', status: Verdicts.COMPILATION_ERROR, stderr: compilation.compileOutput };
    }
    const result = await sandbox.runTestCase(input, job.language, job.timeLimitMs, job.memoryLimitKb);
    const { metrics } = result;
    let status: ICustomRunResponse['status'] = 'Completed';
    if (result.isOomKilled || metrics.exitCode === 137 || metrics.processExitStatus === 137) {
      status = Verdicts.MEMORY_LIMIT_EXCEEDED;
    } else if (result.timedOut || metrics.cpuTimeMs > job.timeLimitMs || metrics.wallTimeSec * 1000 > job.timeLimitMs * 1.5) {
      status = Verdicts.TIME_LIMIT_EXCEEDED;
    } else if (metrics.maxRssKb > job.memoryLimitKb) {
      status = Verdicts.MEMORY_LIMIT_EXCEEDED;
    } else if (metrics.exitCode !== 0 || metrics.processExitStatus !== 0) {
      status = Verdicts.RUNTIME_ERROR;
    } else if (!result.hasMetrics) {
      status = Verdicts.INTERNAL_ERROR;
    }
    return { kind: 'custom', status, stdout: result.actualOutput, stderr: result.stderr,
      executionTimeMs: metrics.cpuTimeMs, memoryUsedKb: metrics.maxRssKb };
  } finally {
    await sandbox.cleanup();
  }
}

export async function evaluateSampleRun(
  job: JudgeJobPayload,
  sampleCases: ITestCaseModel[]
): Promise<ISampleRunResponse> {
  const { code, language, timeLimitMs, memoryLimitKb } = job;
  const sandbox = await ProcessSandbox.create();

  try {
    await sandbox.prepareSourceFile(code, language);
    const compileRes = await sandbox.compile(language, 10000);
    if (!compileRes.success) {
      return {
        verdict: Verdicts.COMPILATION_ERROR,
        totalCases: sampleCases.length,
        passedCases: 0,
        compileOutput: compileRes.compileOutput || 'Compilation failed with errors',
        sampleResults: [],
      };
    }

    const sampleResults: ISampleCaseResult[] = [];
    let passedCount = 0;
    let overallVerdict: Verdict = Verdicts.ACCEPTED;

    for (let i = 0; i < sampleCases.length; i++) {
      const sc = sampleCases[i];
      const caseIndex = i + 1;

      const runRes = await sandbox.runTestCase(
        sc.input,
        language,
        timeLimitMs,
        memoryLimitKb
      );

      const diff = diffOutput(runRes.actualOutput, sc.output);
      let caseVerdict: Verdict = Verdicts.ACCEPTED;

      if (runRes.timedOut || runRes.metrics.cpuTimeMs > timeLimitMs) {
        caseVerdict = Verdicts.TIME_LIMIT_EXCEEDED;
      } else if (runRes.metrics.maxRssKb > memoryLimitKb) {
        caseVerdict = Verdicts.MEMORY_LIMIT_EXCEEDED;
      } else if (runRes.metrics.exitCode !== 0 || runRes.metrics.processExitStatus !== 0) {
        caseVerdict = Verdicts.RUNTIME_ERROR;
      } else if (!diff.isMatch) {
        caseVerdict = Verdicts.WRONG_ANSWER;
      }

      const passed = caseVerdict === Verdicts.ACCEPTED;
      if (passed) {
        passedCount++;
      } else if (overallVerdict === Verdicts.ACCEPTED) {
        overallVerdict = caseVerdict;
      }

      sampleResults.push({
        caseIndex,
        input: sc.input,
        expectedOutput: sc.output,
        actualOutput: runRes.actualOutput,
        passed,
        verdict: caseVerdict,
        executionTimeMs: runRes.metrics.cpuTimeMs,
        memoryUsedKb: runRes.metrics.maxRssKb,
        error: runRes.stderr || undefined,
      });
    }

    return {
      verdict: overallVerdict,
      totalCases: sampleCases.length,
      passedCases: passedCount,
      sampleResults,
    };
  } finally {
    await sandbox.cleanup();
  }
}

export async function evaluateAdminValidation(
  job: JudgeJobPayload,
  testCases: ITestCaseModel[]
): Promise<IAdminValidateSolutionResponse> {
  const { code, language, timeLimitMs, memoryLimitKb } = job;
  const sandbox = await ProcessSandbox.create();

  try {
    await sandbox.prepareSourceFile(code, language);
    const compileRes = await sandbox.compile(language, 10000);
    if (!compileRes.success) {
      return {
        verdict: Verdicts.COMPILATION_ERROR,
        compileOutput: compileRes.compileOutput || 'Compilation failed with errors',
        totalTestCases: testCases.length,
        passedTestCases: 0,
        executionTimeMs: 0,
        memoryUsedKb: 0,
        results: [],
      };
    }

    if (!testCases || testCases.length === 0) {
      return {
        verdict: Verdicts.ACCEPTED,
        totalTestCases: 0,
        passedTestCases: 0,
        executionTimeMs: 0,
        memoryUsedKb: 0,
        results: [],
      };
    }

    let maxTimeMs = 0;
    let maxMemKb = 0;
    let allPassed = true;
    let overallVerdict: Verdict = Verdicts.ACCEPTED;
    const testResults: IAdminValidateTestCaseResult[] = [];

    // Wall-clock budget for admin validation (35s)
    const MAX_VALIDATE_WALL_TIME_MS = 35000;
    const startTime = Date.now();

    for (let i = 0; i < testCases.length; i++) {
      if (Date.now() - startTime > MAX_VALIDATE_WALL_TIME_MS) {
        allPassed = false;
        if (overallVerdict === Verdicts.ACCEPTED) overallVerdict = Verdicts.TIME_LIMIT_EXCEEDED;
        break;
      }

      const tc = testCases[i];
      const runRes = await sandbox.runTestCase(
        tc.input,
        language,
        timeLimitMs,
        memoryLimitKb
      );

      const cpuTimeMs = runRes.metrics.cpuTimeMs;
      const memoryKb = runRes.metrics.maxRssKb;
      maxTimeMs = Math.max(maxTimeMs, cpuTimeMs);
      maxMemKb = Math.max(maxMemKb, memoryKb);

      let testVerdict: Verdict = Verdicts.ACCEPTED;
      if (runRes.isOomKilled || runRes.metrics.exitCode === 137 || runRes.metrics.processExitStatus === 137 || memoryKb > memoryLimitKb) {
        testVerdict = Verdicts.MEMORY_LIMIT_EXCEEDED;
      } else if (runRes.timedOut || cpuTimeMs > timeLimitMs || runRes.metrics.wallTimeSec * 1000 > timeLimitMs * 1.5) {
        testVerdict = Verdicts.TIME_LIMIT_EXCEEDED;
      } else if (runRes.metrics.exitCode !== 0 || runRes.metrics.processExitStatus !== 0) {
        testVerdict = Verdicts.RUNTIME_ERROR;
      } else {
        const diff = diffOutput(runRes.actualOutput, tc.output);
        if (!diff.isMatch) {
          testVerdict = Verdicts.WRONG_ANSWER;
        }
      }

      const passed = testVerdict === Verdicts.ACCEPTED;
      if (!passed) {
        allPassed = false;
        if (overallVerdict === Verdicts.ACCEPTED) {
          overallVerdict = testVerdict;
        }
      }

      testResults.push({
        testCaseIndex: i + 1,
        isSample: tc.isSample ?? false,
        input: tc.input,
        expectedOutput: tc.output,
        actualOutput: runRes.actualOutput,
        passed,
        verdict: testVerdict,
        executionTimeMs: cpuTimeMs,
        memoryUsedKb: memoryKb,
        error: runRes.stderr || undefined,
      });
    }

    const passedCount = testResults.filter((r) => r.passed).length;

    return {
      verdict: allPassed ? Verdicts.ACCEPTED : overallVerdict,
      totalTestCases: testCases.length,
      passedTestCases: passedCount,
      executionTimeMs: maxTimeMs,
      memoryUsedKb: maxMemKb,
      results: testResults,
    };
  } finally {
    await sandbox.cleanup();
  }
}

