import { diffOutput, ISampleCaseResult, ISampleRunResponse, ISubmissionResponse, Verdict, Verdicts } from '@entropy-oj/shared';
import { useState } from 'react';
import { VerdictBadge } from './VerdictBadge';
import './JudgeFeedback.css';
import { SampleHint } from './SampleHint';

export function OutputBlock({ label, value }: { label: string; value: string }) {
  const [copyState, setCopyState] = useState('');
  return <div className="judge-block">
    <div><strong>{label}</strong> <button type="button" className="btn btn-outline" onClick={async () => {
      try { await navigator.clipboard.writeText(value); setCopyState('Copied'); }
      catch { setCopyState('Select the text to copy'); }
    }}>{copyState || 'Copy'}</button></div>
    <pre>{value === '' ? <em>{label.toLowerCase().includes('input') ? 'Empty input' : 'Empty output'}</em> : value}</pre>
  </div>;
}

function CaseDetails({ result }: { result: ISampleCaseResult }) {
  const diff = result.verdict === Verdicts.WRONG_ANSWER ? diffOutput(result.actualOutput, result.expectedOutput) : undefined;
  const line = (value?: string) => value === undefined ? 'Missing line' : value === '' ? 'Blank line' : JSON.stringify(value);
  return <>
    <p>Sample {result.caseIndex} &middot; {result.executionTimeMs} ms &middot; {result.memoryUsedKb} KB</p>
    {diff?.diffLineIndex && <div className="judge-difference">
      <strong>First difference on line {diff.diffLineIndex}</strong>
      <pre>Expected: {line(diff.expectedLine)}{'\n'}Received: {line(diff.actualLine)}</pre>
    </div>}
    {result.error && <OutputBlock label="Standard error" value={result.error} />}
    <OutputBlock label="Input" value={result.input} />
    <OutputBlock label="Your output" value={result.actualOutput} />
    <OutputBlock label="Expected output" value={result.expectedOutput} />
  </>;
}

interface Limits { timeLimitMs: number; memoryLimitKb: number }
function Guidance({ verdict, limits }: { verdict: Verdict; limits: Limits }) {
  switch (verdict) {
    case Verdicts.TIME_LIMIT_EXCEEDED: return <p>Execution exceeded the time limit of {limits.timeLimitMs} ms.</p>;
    case Verdicts.MEMORY_LIMIT_EXCEEDED: return <p>Execution exceeded the memory limit of {limits.memoryLimitKb} KB.</p>;
    case Verdicts.RUNTIME_ERROR: return <p>Your program stopped before completing this case.</p>;
    case Verdicts.INTERNAL_ERROR: return <p>The judge could not finish evaluating this run. Please try again.</p>;
    default: return null;
  }
}

export function SubmissionFeedback({ result, limits }: { result: ISubmissionResponse; limits: Limits }) {
  if (result.verdict === Verdicts.PENDING || result.verdict === Verdicts.ACCEPTED) return null;
  return <section className="judge-feedback" aria-label="Submission diagnosis">
    {result.failedTestCaseNumber && <strong>Evaluation stopped on {result.failure?.caseKind === 'hidden' ? 'hidden ' : ''}case {result.failedTestCaseNumber}.</strong>}
    <Guidance verdict={result.verdict} limits={limits} />
    {result.verdict === Verdicts.COMPILATION_ERROR && <OutputBlock label="Compiler diagnostic" value={result.compileOutput || 'Compilation failed before any cases ran.'} />}
    {result.failure?.caseKind === 'sample' && result.failure.sample && <CaseDetails result={result.failure.sample} />}
  </section>;
}

export function SampleFeedback({ run, index, select, limits }: {
  run: ISampleRunResponse; index: number; select: (i: number) => void; limits: Limits;
}) {
  const result = run.sampleResults[index] || run.sampleResults[0];
  return <section className="judge-feedback" aria-label="Sample results">
    <strong aria-live="polite">{run.passedCases} of {run.totalCases} samples passed</strong>
    {run.verdict === Verdicts.COMPILATION_ERROR && <><p>Compilation failed before any samples ran.</p><OutputBlock label="Compiler diagnostic" value={run.compileOutput || 'No diagnostic available.'} /></>}
    <div className="judge-cases">{run.sampleResults.map((item, i) =>
      <button type="button" key={item.caseIndex} aria-pressed={i === index} className={'case-pill-btn ' + (i === index ? 'active ' : '') + (item.passed ? 'passed' : 'failed')} onClick={() => select(i)}>
        Sample {item.caseIndex} &middot; {item.passed ? 'Passed' : item.verdict}
      </button>)}</div>
    {result && <div key={result.caseIndex}><VerdictBadge verdict={result.verdict} /><Guidance verdict={result.verdict} limits={limits} /><CaseDetails result={result} /></div>}
    {run.hintRunId && <SampleHint key={run.hintRunId} id={run.hintRunId} />}
  </section>;
}

