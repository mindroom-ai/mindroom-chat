import { lazy, Suspense, useRef, useState } from 'react';
import type { Room } from 'matrix-js-sdk';
import type { CallTranscript } from '../../../matrix/protocol/callTranscript';
import * as css from './ShareExcerptAction.css';
import { shareStrings as s } from './strings';

const LazyCallTranscriptShareDialog = lazy(() => import('./CallTranscriptShareDialog'));

export function ShareExcerptAction({
  room,
  transcript,
}: {
  room: Room;
  transcript: CallTranscript;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  return (
    <div className={css.Footer}>
      <button
        ref={buttonRef}
        className={css.Trigger}
        type="button"
        aria-haspopup="dialog"
        data-call-transcript-share=""
        onClick={() => setDialogOpen(true)}
      >
        {s.action}
      </button>
      {dialogOpen && (
        <Suspense fallback={null}>
          <LazyCallTranscriptShareDialog
            sourceRoom={room}
            transcript={transcript}
            opener={buttonRef.current ?? undefined}
            requestClose={() => setDialogOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
