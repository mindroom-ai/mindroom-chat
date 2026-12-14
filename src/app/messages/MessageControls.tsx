import classNames from 'classnames';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { Box, Icon, Icons, Spinner, Text } from 'folds';
import { unknownRunAmounts } from '../event-store/threads/threadConversationCost';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import { SheetTitleBar } from '../ui/DialogChrome.css';
import { Dialog, Header } from '../ui/glass/GlassPrimitives';
import { MenuEntry } from '../ui/MenuEntry';
import { ModalLayer } from '../ui/ModalLayer';
import { glassDenseOverBackdrop } from '../ui/styles/Glass.css';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { saveFile } from '../native/nativeFileSave';
import { getAiRunInfo, withoutAiRunCost, type AiRunInfo } from '../matrix/protocol/aiRun';
import { getLongTextSource, type LongTextSource } from '../matrix/protocol/longText';
import { downloadLongTextSidecarBlob, getLongTextDownloadName } from './content/longTextDownload';
import { useLongTextResolvedContent } from './content/useResolvedMessageContent';
import { hasRenderableAiRunDetails } from './agent-run/aiRunDisplay';
import { ReplyDetails } from './reply/ReplyDetails';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { RunStatsIcon } from './RunStatsIcon';
import * as css from './MessageControls.css';

/** What a message hands to its header and menu so both open the same Reply stats dialog. */
export type AiRunControlsRenderProps = {
  open: boolean;
  openDetails: (returnFocus?: () => HTMLElement | false) => void;
  closeDetails: () => void;
};

/**
 * MindRoom state of one message for its controls: the reply's run metadata and, for a reply
 * whose text overflowed into a sidecar file, that file (loaded while the menu is open, so Copy
 * Text copies the whole reply).
 */
export const useMessageControls = (
  content: Record<string, unknown>,
  menuOpen: boolean,
  mEvent?: MatrixEvent
) => {
  const mx = useMatrixClient();
  const viewerId = mx.getUserId();
  const roomId = mEvent?.getRoomId?.();
  const room = roomId ? mx.getRoom(roomId) : undefined;
  const trustVersion = useAgentTrustVersion(roomId);
  const sender = mEvent?.getSender();
  const aiRunInfo = useMemo(() => {
    void trustVersion;
    const info = getAiRunInfo(content);
    // Anyone can write the run keys; a cost counts only from MindRoom's own accounts.
    if (
      info &&
      (info.costUsd !== undefined ||
        info.subagentsCostUsd !== undefined ||
        info.workflowsCostUsd !== undefined ||
        info.costUnknown !== undefined) &&
      !isTrustedMindroomAgent(sender, viewerId, room)
    )
      return withoutAiRunCost(info);
    return info;
  }, [content, room, sender, trustVersion, viewerId]);
  const longTextSource = useMemo(() => getLongTextSource(content), [content]);
  const resolvedLongTextContent = useLongTextResolvedContent(longTextSource, menuOpen);

  return {
    aiRunInfo,
    eventId: mEvent?.getId(),
    longTextSource,
    resolvedLongTextContent,
    longTextLoading: !!longTextSource && menuOpen && resolvedLongTextContent === undefined,
  };
};

const REPLY_STATS_LABEL = 'mindroomUi.messages.mindroomMessageControls.replyDetails';

type AiRunControlsProps = {
  /** The reply's run details; without them there is no dialog and the children get no controls. */
  info: AiRunInfo | undefined;
  /** Resolved message content; the stream may have stopped without an ai_run status. */
  content?: Record<string, unknown>;
  eventId?: string;
  children: (controls: AiRunControlsRenderProps | undefined) => ReactNode;
};

/** Owns the Reply stats dialog of an agent reply; the children render its triggers. */
export function AiRunControls({ info, content, eventId, children }: AiRunControlsProps) {
  const renderableInfo = info && hasRenderableAiRunDetails(info) ? info : undefined;
  const [returnFocus, setReturnFocus] = useState<() => HTMLElement | false>();
  const open = returnFocus !== undefined;
  const openDetails = useCallback<AiRunControlsRenderProps['openDetails']>(
    (getTarget = () => false) => setReturnFocus(() => getTarget),
    []
  );
  const closeDetails = useCallback(() => setReturnFocus(undefined), []);
  const hasDetails = !!renderableInfo;
  useEffect(() => {
    if (!hasDetails) closeDetails();
  }, [hasDetails, closeDetails]);
  const controls = useMemo(
    () => ({ open, openDetails, closeDetails }),
    [open, openDetails, closeDetails]
  );
  const { t } = useTranslation();
  const title = t(REPLY_STATS_LABEL);
  // The dialog opens with focus on Close, so Escape, Enter or Space can dismiss it at once.
  const closeRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      {children(renderableInfo && controls)}
      {renderableInfo && returnFocus && (
        <ModalLayer
          aria-label={title}
          onClose={closeDetails}
          focus={{
            initialFocus: () => closeRef.current ?? false,
            setReturnFocus: returnFocus,
            // Defer the trap's focus return past unmount, when React dispatches focus events again.
            checkCanReturnFocus: () => Promise.resolve(),
          }}
        >
          <Dialog
            className={classNames(glassDenseOverBackdrop, css.ReplyStatsDialog)}
            variant="Background"
          >
            <Header flat className={SheetTitleBar} size="500">
              <Box alignItems="Center" grow="Yes" gap="300" className={css.ReplyStatsTitle}>
                <Icon src={RunStatsIcon} size="200" />
                <Text as="h2" size="H4">
                  {title}
                </Text>
              </Box>
              <DialogCloseButton
                ref={closeRef}
                label={t('mindroomUi.messages.mindroomMessageControls.close')}
                onClick={closeDetails}
              />
            </Header>
            <SheetScrollArea tabIndex={0}>
              <ReplyDetails
                info={renderableInfo}
                eventId={eventId}
                costUnknown={content && unknownRunAmounts(renderableInfo, content).cost}
              />
            </SheetScrollArea>
          </Dialog>
        </ModalLayer>
      )}
    </>
  );
}

/** "Reply stats" in the message menu of an agent reply. */
export function AiRunMenuItem(props: { onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <MenuEntry
      label={t(REPLY_STATS_LABEL)}
      icon={RunStatsIcon}
      aria-haspopup="dialog"
      onSelect={props.onOpen}
    />
  );
}

type DownloadState = 'idle' | 'saving' | 'failed';

/**
 * Save the sidecar file holding the full text of a long reply. A failed save offers a retry that
 * reuses the downloaded file; a cancelled native save picker leaves the menu open.
 */
export function DownloadOriginalMenuItem({
  source,
  onClose,
}: {
  source: LongTextSource;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const [state, setState] = useState<DownloadState>('idle');
  const activeRef = useRef(false);
  const blobRef = useRef<{ source: LongTextSource; blob: Blob }>(undefined);

  const handleClick = async () => {
    if (activeRef.current) return;
    activeRef.current = true;
    setState('saving');
    try {
      let blob = blobRef.current?.source === source ? blobRef.current.blob : undefined;
      if (!blob) {
        blob = await downloadLongTextSidecarBlob(mx, source, true);
        blobRef.current = { source, blob };
      }
      const saved = await saveFile(blob, getLongTextDownloadName(source));
      setState('idle');
      if (saved) onClose?.();
    } catch {
      setState('failed');
    } finally {
      activeRef.current = false;
    }
  };

  const label =
    state === 'failed'
      ? t('mindroomUi.messages.mindroomMessageControls.retryDownloadOriginal')
      : t('mindroomUi.messages.mindroomMessageControls.downloadOriginal');

  return (
    <MenuEntry
      label={label}
      icon={state === 'failed' ? Icons.Warning : Icons.Download}
      critical={state === 'failed'}
      trailing={state === 'saving' ? <Spinner size="100" variant="Secondary" /> : undefined}
      aria-busy={state === 'saving'}
      onSelect={() => {
        void handleClick();
      }}
    />
  );
}
