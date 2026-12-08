import { ExecutionLimits, ICustomRunResponse } from '@entropy-oj/shared';
import { OutputBlock } from './JudgeFeedback';

export function CustomInput({ value, change, run, disabled }: {
  value: string; change: (input: string) => void; run: () => void; disabled: boolean;
}) {
  const tooLarge = new TextEncoder().encode(value).length > ExecutionLimits.MAX_CUSTOM_INPUT_BYTES;
  return <div className="judge-custom">
    <label htmlFor="custom-stdin">Standard input</label>
    <textarea id="custom-stdin" aria-describedby="stdin-help" spellCheck={false} rows={5}
      value={value} onChange={e => change(e.target.value)} />
    <p id="stdin-help">Use the problem's input format. Empty input is allowed. Limit 32 KB.</p>
    {tooLarge && <p role="alert">Shorten your input to 32 KB or less.</p>}
    <button type="button" className="btn btn-outline" disabled={disabled || tooLarge} onClick={run}>Run custom input</button>
  </div>;
}

export function CustomResult({ result, input }: { result: ICustomRunResponse; input: string }) {
  return <section className="judge-feedback" aria-live="polite">
    <strong>Custom run &middot; {result.status}</strong>
    {result.status === 'Completed' && <p>Execution finished. Compare the output with what you expected.</p>}
    {result.status === 'Internal Error' && <p>The judge could not confirm that your program finished. Please run it again.</p>}
    {result.executionTimeMs !== undefined && <p>{result.executionTimeMs} ms &middot; {result.memoryUsedKb} KB</p>}
    <OutputBlock label="Input used for this run" value={input} />
    {result.stdout !== undefined && <OutputBlock label="Your output" value={result.stdout} />}
    {result.stderr && <OutputBlock label={result.status === 'Compilation Error' ? 'Compiler diagnostic' : 'Standard error'} value={result.stderr} />}
  </section>;
}

