import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { Box, Icon, IconButton, Icons, Spinner, Text } from 'folds';
import { unknownRunAmounts } from '../event-store/threads/threadConversationCost';
import { PageScroll } from '../ui/page/PageScroll';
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
import { forwardStrings } from './forward/strings';
import * as css from './MessageControls.css';

/** What a message hands to its header and menu so both open the same reply details. */
export type AiRunControlsRenderProps = {
  open: boolean;
  openDetails: () => void;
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

const getRefElement = (ref: Ref<HTMLDivElement> | undefined): HTMLElement | null => {
  if (!ref || typeof ref === 'function') return null;
  return ref.current;
};

/** The dialog's title, which both of its triggers also carry as their name. */
const useReplyDetailsLabel = (): string =>
  useTranslation().t('mindroomUi.messages.mindroomMessageControls.replyDetails');

/** Title on the left, a close button on the right; stays put while the details scroll. */
function ReplyDetailsHeader({
  title,
  onClose,
  closeRef,
}: {
  title: string;
  onClose: () => void;
  closeRef: Ref<HTMLButtonElement>;
}) {
  const { t } = useTranslation();
  const closeLabel = t('mindroomUi.messages.mindroomMessageControls.close');
  return (
    <Header variant="Surface" size="500" style={{ paddingInline: 12, paddingBlock: 0 }}>
      <Box alignItems="Center" grow="Yes">
        <Text size="H4">{title}</Text>
      </Box>
      <IconButton ref={closeRef} onClick={onClose} aria-label={closeLabel} size="300">
        <Icon src={Icons.Cross} />
      </IconButton>
    </Header>
  );
}

type AiRunControlsProps = {
  /** The reply's run details; without them there is no dialog and the children get no controls. */
  info: AiRunInfo | undefined;
  /** Resolved message content; the stream may have stopped without an ai_run status. */
  content?: Record<string, unknown>;
  eventId?: string;
  /** The message element; focus returns there when the dialog closes. */
  forwardedRef?: Ref<HTMLDivElement>;
  children: (controls: AiRunControlsRenderProps | undefined) => ReactNode;
};

/** Owns the Reply details dialog of an agent reply; the children render its triggers. */
export function AiRunControls({
  info,
  content,
  eventId,
  forwardedRef,
  children,
}: AiRunControlsProps) {
  const renderableInfo = info && hasRenderableAiRunDetails(info) ? info : undefined;
  const [open, setOpen] = useState(false);
  const openDetails = useCallback(() => setOpen(true), []);
  const closeDetails = useCallback(() => setOpen(false), []);
  const hasDetails = !!renderableInfo;
  useEffect(() => {
    if (!hasDetails) setOpen(false);
  }, [hasDetails]);
  const controls = useMemo(
    () => ({ open, openDetails, closeDetails }),
    [open, openDetails, closeDetails]
  );
  const title = useReplyDetailsLabel();
  // The dialog opens with focus on Close, so Escape, Enter or Space can dismiss it at once.
  const closeRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      {children(renderableInfo && controls)}
      {renderableInfo && (
        <ModalLayer
          open={open}
          onClose={closeDetails}
          focus={{
            initialFocus: () => closeRef.current ?? false,
            setReturnFocus: () => getRefElement(forwardedRef) ?? false,
          }}
        >
          <Dialog
            className={glassDenseOverBackdrop}
            variant="Background"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            // As wide as the details, which set their own width for desktop and phone.
            style={{ width: 'fit-content', maxWidth: 'calc(100vw - 24px)' }}
          >
            <PageScroll
              header={
                <ReplyDetailsHeader title={title} onClose={closeDetails} closeRef={closeRef} />
              }
              className={css.ReplyDetailsScroll}
            >
              <ReplyDetails
                info={renderableInfo}
                eventId={eventId}
                costUnknown={content && unknownRunAmounts(renderableInfo, content).cost}
              />
            </PageScroll>
          </Dialog>
        </ModalLayer>
      )}
    </>
  );
}

/** "Reply details" in the message menu of an agent reply. */
export function AiRunMenuItem(props: { onOpen: () => void }) {
  const label = useReplyDetailsLabel();
  return (
    <MenuEntry label={label} icon={RunStatsIcon} aria-haspopup="dialog" onSelect={props.onOpen} />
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
      after={state === 'saving' ? <Spinner size="100" variant="Secondary" /> : undefined}
      aria-busy={state === 'saving'}
      onSelect={() => {
        void handleClick();
      }}
    />
  );
}

/** Opens the row-owned forward dialog, including on the phone's More Options menu. */
export function MessageForwardItem({ onOpen }: { onOpen: () => void }) {
  return (
    <MenuEntry
      label={forwardStrings.action}
      icon={Icons.ArrowRight}
      directional
      aria-haspopup="dialog"
      onSelect={onOpen}
    />
  );
}
