import { Suspense, useRef, useState } from 'react';
import type { Room } from 'matrix-js-sdk';
import { Text } from 'folds';
import { lazyPart } from '../../../lib/lazyPart';
import type { CallTranscript } from '../../../matrix/protocol/callTranscript';
import { DialogCloseButton } from '../../../ui/DialogChrome';
import { SheetTitleBar } from '../../../ui/DialogChrome.css';
import { Header } from '../../../ui/glass/GlassPrimitives';
import { Modal500 } from '../../../ui/Modal500';
import { PartUnavailable } from '../../../ui/PartUnavailable';
import * as css from './ShareExcerptAction.css';
import { shareStrings as s } from './strings';

const LazyCallTranscriptShareDialog = lazyPart(
  () => import('./CallTranscriptShareDialog'),
  function Unavailable({ opener, requestClose, retryLoad }) {
    return (
      <Modal500 narrow fitContent opener={opener} requestClose={requestClose}>
        <Header size="500" className={SheetTitleBar}>
          <Text as="h2" size="H5" data-dialog-title="">
            {s.dialog}
          </Text>
          <DialogCloseButton label={s.close} onClick={requestClose} />
        </Header>
        <PartUnavailable retryLoad={retryLoad} />
      </Modal500>
    );
  }
);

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
