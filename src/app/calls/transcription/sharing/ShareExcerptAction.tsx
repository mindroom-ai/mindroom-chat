import { useTranslation } from 'react-i18next';
import { Suspense, useState } from 'react';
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

const LazyCallTranscriptShareDialog = lazyPart(
  () => import('./CallTranscriptShareDialog'),
  function Unavailable({ opener, requestClose, retryLoad }) {
    const { t } = useTranslation();
    return (
      <Modal500 narrow fitContent opener={opener} requestClose={requestClose}>
        <Header size="500" className={SheetTitleBar}>
          <Text as="h2" size="H5" data-dialog-title="">
            {t('featureUi.transcriptSharing.dialog')}
          </Text>
          <DialogCloseButton
            label={t('featureUi.transcriptSharing.close')}
            onClick={requestClose}
          />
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
  const { t } = useTranslation();
  const [opener, setOpener] = useState<HTMLButtonElement>();
  return (
    <div className={css.Footer}>
      <button
        className={css.Trigger}
        type="button"
        aria-haspopup="dialog"
        data-call-transcript-share=""
        onClick={(event) => setOpener(event.currentTarget)}
      >
        {t('featureUi.transcriptSharing.action')}
      </button>
      {opener && (
        <Suspense fallback={null}>
          <LazyCallTranscriptShareDialog
            sourceRoom={room}
            transcript={transcript}
            opener={opener}
            requestClose={() => setOpener(undefined)}
          />
        </Suspense>
      )}
    </div>
  );
}
