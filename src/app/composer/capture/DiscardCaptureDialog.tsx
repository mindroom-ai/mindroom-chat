import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Text, config } from 'folds';
import { Dialog } from '../../ui/glass/GlassPrimitives';
import { ModalLayer } from '../../ui/ModalLayer';
import { KitButton } from '../../ui/kit/Button';
import { SheetActions } from '../../ui/kit/PropertyList';
import type { LiveCaptureKind } from './liveCapture';

type DiscardCaptureDialogProps = {
  kind: LiveCaptureKind;
  open: boolean;
  onCancel: () => void;
  /** Confirmed: only now does the capture go. Resolves once its disk copy is gone. */
  onDiscard: () => Promise<void>;
};

/**
 * Asks before a longer voice recording or dictation is discarded, live or parked. Focus starts
 * on Cancel and stays inside; Escape or a press outside cancels. It stays busy until the disk
 * delete settles; the discard itself tracks reload protection whether confirmed or immediate.
 * It offers no notice place, or the capture it asks about would move into it
 * (`LiveCaptureIndicator.tsx`).
 */
export function DiscardCaptureDialog({
  kind,
  open,
  onCancel,
  onDiscard,
}: DiscardCaptureDialogProps) {
  const { t } = useTranslation();
  const title =
    kind === 'voice'
      ? t('mindroomUi.voice.voiceRecorderDialog.discardVoiceRecording')
      : t('composer.dictation.discardConfirmTitle');
  const body =
    kind === 'voice'
      ? t('mindroomUi.voice.voiceRecorderDialog.thisRecordingHasNotBeenSentDiscardItPermanently')
      : t('composer.dictation.discardConfirmBody');
  const [busy, setBusy] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // The buttons stay enabled, so the focus kept inside always has a place.
  const discard = () => {
    if (busy) return;
    setBusy(true);
    void onDiscard().finally(() => setBusy(false));
  };
  return (
    <ModalLayer
      aria-label={title}
      open={open || busy}
      busy={busy}
      onClose={onCancel}
      focus={{ initialFocus: () => cancelRef.current ?? false }}
    >
      <Dialog variant="Surface" noticeSlot={false}>
        <Box direction="Column" gap="300" style={{ padding: config.space.S400, maxWidth: 360 }}>
          <Text size="H5">{title}</Text>
          <Text size="T300">{body}</Text>
          <SheetActions layout="stacked">
            <KitButton tone="critical" fill="Solid" onClick={discard}>
              {t('mindroomUi.voice.voiceRecorderDialog.discard')}
            </KitButton>
            <KitButton ref={cancelRef} tone="neutral" onClick={busy ? undefined : onCancel}>
              {t('mindroomUi.voice.voiceRecorderDialog.cancel')}
            </KitButton>
          </SheetActions>
        </Box>
      </Dialog>
    </ModalLayer>
  );
}
