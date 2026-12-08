import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';

export function SampleHint({ id }: { id: string }) {
  const [loading, setLoading] = useState(false);
  const [hint, setHint] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function request() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    try {
      const response = await api.post('/ai/hints/sample', { runId: id }, { signal: controller.signal });
      if (!controller.signal.aborted) setHint(response.data.data.hint);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Unable to load hint.');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  return <aside aria-label="Sample debugging hint" aria-live="polite">
    {hint ? <p>{hint}</p> : <button type="button" className="btn btn-outline" disabled={loading} onClick={request}>
      {loading ? 'Getting hint...' : 'Get AI hint for this run'}
    </button>}
    {error && <p role="alert">{error}</p>}
  </aside>;
}

