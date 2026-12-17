import { useEffect, useState } from 'react';
import { formatSeconds, type Step } from '@/lib/steps';
import { Icon } from './icon';

/** The live view of a run: one row per tool call, plus a last row while the model is thinking. */
export function LiveProgress({ steps, startedAt }: { steps: Step[]; startedAt: number }) {
  const thinking = !steps.some((step) => step.kind === 'tool' && step.status === 'running');

  return (
    <div className="card progress">
      <header>
        <div>
          <h2>Researching your question</h2>
          <p>Each step appears here as the agent works</p>
        </div>
        <Elapsed startedAt={startedAt} />
      </header>
      <ol className="steps">
        {steps.map((step, index) => (
          <StepRow key={index} step={step} />
        ))}
        {thinking && (
          <li className="step active">
            <StepMark status="running" />
            <div className="step-text">
              <strong>
                Thinking <Dots />
              </strong>
            </div>
          </li>
        )}
      </ol>
      <div className="skeleton" aria-hidden="true">
        <span>Preparing the answer</span>
        <i />
        <i />
        <i />
      </div>
    </div>
  );
}

/** What the agent did, collapsed, for a finished run. */
export function ProgressSummary({ steps, durationMs }: { steps: Step[]; durationMs?: number }) {
  if (steps.length === 0) return null;
  const failed = steps.filter((step) => step.kind === 'tool' && step.status === 'error').length;
  return (
    <details className="card summary">
      <summary>
        <span>
          {plural(steps.length, 'step')}
          {failed > 0 && ` · ${plural(failed, 'error')}`}
        </span>
        {durationMs !== undefined && <span className="mono">{formatSeconds(durationMs)}</span>}
        <Icon name="chevron" />
      </summary>
      <ol className="steps">
        {steps.map((step, index) => (
          <StepRow key={index} step={step} />
        ))}
      </ol>
    </details>
  );
}

export function Dots() {
  return (
    <span className="dots" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

function StepRow({ step }: { step: Step }) {
  if (step.kind === 'thought') {
    return (
      <li className="step">
        <StepMark status="thought" />
        <p className="step-text thought">{step.content}</p>
      </li>
    );
  }

  const { status, title, detail, durationMs, args, result } = step;
  const label =
    durationMs !== undefined
      ? formatSeconds(durationMs)
      : { running: 'Running', stopped: 'Stopped', error: 'Failed', done: '' }[status];
  return (
    <li className={`step ${status === 'running' ? 'active' : ''}`}>
      <StepMark status={status} />
      <details>
        <summary>
          <span className="step-text">
            <strong>
              {title} {status === 'running' && <Dots />}
              {status === 'error' && <span className="sr-only">(failed)</span>}
            </strong>
            {detail && <span className={status === 'error' ? 'error' : undefined}>{detail}</span>}
          </span>
          <span className="mono">{label}</span>
          <Icon name="chevron" />
        </summary>
        <pre>{JSON.stringify({ arguments: args, result }, null, 2)}</pre>
      </details>
    </li>
  );
}

const MARKS = {
  running: 'sync',
  done: 'check',
  error: 'alert',
  stopped: 'minus',
  thought: 'thought',
} as const;

function StepMark({ status }: { status: keyof typeof MARKS }) {
  return (
    <span className={`step-mark ${status}`}>
      <Icon name={MARKS[status]} size={14} />
    </span>
  );
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, []);
  return <span className="mono">{formatSeconds(Math.max(0, now - startedAt))} elapsed</span>;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
