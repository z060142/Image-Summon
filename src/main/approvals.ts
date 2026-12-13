import { Mode } from './config';

/*
 * User approval for agent-requested generators. An agent may ask for a generator other than the user's default
 * for one request; the request waits here until the user answers in Image Summon. The saved default never changes.
 * The UI (an Electron dialog) is plugged in by main.ts so this module stays free of Electron.
 */

export interface ApprovalRequest {
  jobId: string;
  client?: string;
  service: Mode;
  serviceLabel: string;
  model: string;
  defaultLabel: string;
  prompt: string;
  /** Aborted on timeout or when the job is cancelled; the handler must then close its UI and resolve false. */
  signal: AbortSignal;
}

export type ApprovalHandler = (req: ApprovalRequest) => Promise<boolean>;

let handler: ApprovalHandler | null = null;
let queue: Promise<unknown> = Promise.resolve();

export function setApprovalHandler(h: ApprovalHandler | null) {
  handler = h;
}

export type ApprovalOutcome = 'approved' | 'denied' | 'timeout' | 'cancelled' | 'unavailable';

/** Ask the user (one dialog at a time). Resolves 'approved' only on an explicit yes. */
export function requestApproval(req: Omit<ApprovalRequest, 'signal'>, opts: { signal: AbortSignal; timeoutMs: number }): Promise<ApprovalOutcome> {
  const run = async (): Promise<ApprovalOutcome> => {
    if (opts.signal.aborted) return 'cancelled';
    if (!handler) return 'unavailable';
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, Math.max(1000, opts.timeoutMs));
    const onAbort = () => ctrl.abort();
    opts.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const ok = await handler({ ...req, signal: ctrl.signal });
      if (opts.signal.aborted) return 'cancelled';
      if (timedOut) return 'timeout';
      return ok ? 'approved' : 'denied';
    } catch {
      return opts.signal.aborted ? 'cancelled' : timedOut ? 'timeout' : 'denied';
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}
