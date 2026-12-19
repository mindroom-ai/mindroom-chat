import { isDeepTraceRecording } from '../diagnostics/deepTrace';
import { isNativeIOSDiagnosticsAvailable } from '../diagnostics/nativeDiagnosticsBridge';
import { logTimelineDebug } from '../diagnostics/timelineDebug';

type Phase = 'render' | 'reveal' | 'blocked' | 'placement' | 'loss' | 'contact';

export type ThreadViewportTrace = (
  phase: Phase,
  element: HTMLElement | null,
  metrics?: Record<string, number | boolean | undefined>
) => void;

const px = (value: number) => Math.max(0, Math.round(value));

/** At most one sample per phase per thread open, across commits and observers. */
export const createThreadViewportTrace = (traceId: string): ThreadViewportTrace => {
  const logged = new Set<Phase>();
  return (phase, element, metrics) => {
    if (!isDeepTraceRecording() || logged.has(phase)) return;
    if (phase === 'render' && !isNativeIOSDiagnosticsAvailable()) return;
    logged.add(phase);
    logTimelineDebug(
      traceId,
      phase === 'render' ? 'thread-render-snapshot' : `thread-viewport-${phase}`,
      {
        ...metrics,
        ...(element && {
          scrollTop: px(element.scrollTop),
          clientHeight: px(element.clientHeight),
          scrollHeight: px(element.scrollHeight),
        }),
      },
      { deepTraceOnly: true }
    );
  };
};
