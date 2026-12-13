import { useTranslation } from 'react-i18next';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useInRouterContext } from 'react-router-dom';
import { Button, Text } from 'folds';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../../matrix/hooks/useMatrixClient';
import type { CallTranscript } from '../../../matrix/protocol/callTranscript';
import { useRoomNavigate } from '../../../navigation/useRoomNavigate';
import { DialogCloseButton, SheetScrollArea } from '../../../ui/DialogChrome';
import {
  SheetFooter,
  SheetRow,
  SheetRowActionIdle,
  SheetTitleBar,
} from '../../../ui/DialogChrome.css';
import { ownDirectionLine } from '../../../ui/directional';
import { Header } from '../../../ui/glass/GlassPrimitives';
import { Modal500 } from '../../../ui/Modal500';
import { Segment, Segments } from '../../../ui/styles/Segmented.css';
import { ExcerptEditor } from './ExcerptEditor';
import { ExcerptPreview } from './ExcerptPreview';
import { formatExcerpt, type ExcerptContent } from './formatExcerpt';
import type { ShareRoomCandidate } from './roomCandidates';
import { ShareRoomLabel, useShareRooms } from './ShareRoomPicker';
import {
  addExcerptDraft,
  createInitialDrafts,
  removeExcerptDraft,
  type ExcerptDraft,
} from './segments';
import {
  createExcerptSender,
  ShareTargetError,
  translateShareError,
  type ShareErrorCode,
  validateShareTarget,
} from './sendExcerpt';
import * as css from './CallTranscriptShareDialog.css';

type DialogProps = {
  sourceRoom: Room;
  transcript: CallTranscript;
  opener?: HTMLButtonElement;
  requestClose: () => void;
};

type ShareItem = {
  id: number;
  room: ShareRoomCandidate;
  content: ExcerptContent;
  send: ReturnType<typeof createExcerptSender>;
};

type SharePhase =
  | { kind: 'edit' }
  | { kind: 'confirm'; items: readonly ShareItem[] }
  | { kind: 'deliver'; items: readonly ShareItem[]; sending: boolean };

type ExcerptDelivery =
  | { status: 'sending' }
  | { status: 'sent'; eventId: string }
  | { status: 'failed'; error: ShareErrorCode };

function OpenRoom({
  roomId,
  eventId,
  close,
  disabled,
}: {
  roomId: string;
  eventId: string;
  close: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const { navigateRoomFocusEvent } = useRoomNavigate();
  return (
    <Button
      type="button"
      className={SheetRowActionIdle}
      size="300"
      disabled={disabled}
      onClick={() => {
        close();
        navigateRoomFocusEvent(roomId, eventId);
      }}
    >
      {t('featureUi.transcriptSharing.openRoom')}
    </Button>
  );
}

function ShareDialogSession({
  mx,
  sourceRoom,
  transcript,
  opener,
  requestClose,
}: DialogProps & { mx: MatrixClient }) {
  const { t, i18n } = useTranslation();
  const routed = useInRouterContext();
  // Keep draft turn indices tied to the transcript that opened this session.
  const [sessionTranscript] = useState(transcript);
  const [drafts, setDrafts] = useState(() =>
    createInitialDrafts(t, sessionTranscript.turns.length)
  );
  const [activeId, setActiveId] = useState(drafts[0]!.id);
  const nextId = useRef(drafts[0]!.id + 1);
  const activeIndex = Math.max(
    0,
    drafts.findIndex(({ id }) => id === activeId)
  );
  const draft = drafts[activeIndex]!;
  const [phase, setPhase] = useState<SharePhase>({ kind: 'edit' });
  const previousPhase = useRef(phase.kind);
  const [delivery, setDelivery] = useState<Record<number, ExcerptDelivery>>({});
  const isSending = phase.kind === 'deliver' && phase.sending;
  const inFlight = useRef(false);
  const alive = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const phaseHeading = useRef<HTMLHeadingElement>(null);
  const baseId = useId();
  const tabId = (id: number) => `${baseId}-tab-${id}`;
  const activeTabId = tabId(activeId);
  const { rooms, sourceEncrypted } = useShareRooms(mx, sourceRoom.roomId);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    const backToEdit = previousPhase.current === 'confirm' && phase.kind === 'edit';
    previousPhase.current = phase.kind;
    if (phase.kind === 'deliver') return;
    if (scroll.current) scroll.current.scrollTop = 0;
    if (phase.kind === 'confirm') {
      phaseHeading.current?.focus();
    } else {
      const activeTab = document.getElementById(activeTabId);
      activeTab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      if (backToEdit) activeTab?.focus();
    }
  }, [phase.kind, activeTabId]);
  useLayoutEffect(() => {
    if (isSending) phaseHeading.current?.focus();
  }, [isSending]);

  const edit = (patch: Partial<Omit<ExcerptDraft, 'id'>>) =>
    setDrafts((previous) =>
      previous.map((item) => (item.id === activeId ? { ...item, ...patch } : item))
    );
  const switchTab = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: ExcerptDraft | undefined;
    switch (event.key) {
      case 'Home':
        next = drafts[0];
        break;
      case 'End':
        next = drafts.at(-1);
        break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const tabList = event.currentTarget.parentElement;
        const rtl = tabList !== null && getComputedStyle(tabList).direction === 'rtl';
        const step = (event.key === 'ArrowRight') !== rtl ? 1 : -1;
        next = drafts[(index + step + drafts.length) % drafts.length];
        break;
      }
      default:
        return;
    }
    if (!next) return;
    event.preventDefault();
    setActiveId(next.id);
    document.getElementById(tabId(next.id))?.focus();
  };

  const reviewRoom = (item: ExcerptDraft) =>
    item.title.trim() && item.selectedIndices.size > 0
      ? rooms.find((room) => room.roomId === item.destinationRoomId && !room.blockedByE2ee)
      : undefined;
  const canReview = phase.kind === 'edit' && drafts.every(reviewRoom);
  const prepareReview = () => {
    const snapshot: ShareItem[] = [];
    for (const item of drafts) {
      const room = reviewRoom(item);
      if (!room) return;
      const content = formatExcerpt(t, sourceRoom, sessionTranscript, item, i18n.language);
      snapshot.push({
        id: item.id,
        room,
        content,
        send: createExcerptSender(mx, sourceRoom.roomId, room.roomId, content),
      });
    }
    setPhase({ kind: 'confirm', items: snapshot });
  };

  const targetError = (roomId: string): ShareErrorCode | undefined => {
    try {
      validateShareTarget(mx, sourceRoom.roomId, roomId);
    } catch (error) {
      return error instanceof ShareTargetError ? error.code : 'unavailable';
    }
    return undefined;
  };
  const confirmErrors =
    phase.kind === 'confirm'
      ? new Map<number, string>(
          phase.items.flatMap(({ id, room }) => {
            const error = targetError(room.roomId);
            return error === undefined ? [] : [[id, translateShareError(t, error)]];
          })
        )
      : undefined;

  const deliver = async (items: readonly ShareItem[], pending = items) => {
    if (inFlight.current) return;
    // Room policy can change between rendering the review and clicking Confirm.
    if (
      phase.kind === 'confirm' &&
      items.some(({ room }) => targetError(room.roomId) !== undefined)
    ) {
      setPhase({ kind: 'confirm', items });
      return;
    }
    inFlight.current = true;
    setPhase({ kind: 'deliver', items, sending: true });
    const update = (id: number, next: ExcerptDelivery) => {
      if (alive.current) setDelivery((previous) => ({ ...previous, [id]: next }));
    };
    try {
      for (const item of pending) {
        if (!alive.current) break;
        update(item.id, { status: 'sending' });
        try {
          const eventId = await item.send(() => alive.current);
          update(item.id, { status: 'sent', eventId });
        } catch (error) {
          update(item.id, {
            status: 'failed',
            error: error instanceof ShareTargetError ? error.code : 'failed',
          });
        }
      }
    } finally {
      inFlight.current = false;
      if (alive.current) setPhase({ kind: 'deliver', items, sending: false });
    }
  };

  const close = () => {
    if (!inFlight.current) requestClose();
  };
  const failed =
    phase.kind === 'deliver'
      ? phase.items.filter(({ id }) => delivery[id]?.status === 'failed')
      : [];

  return (
    <Modal500 opener={opener} requestClose={close} closeDisabled={isSending} fillPhoneScreen>
      <Header size="500" className={`${SheetTitleBar} ${css.Header}`}>
        <Text as="h2" size="H5" data-dialog-title="">
          {t('featureUi.transcriptSharing.dialog')}
        </Text>
        <DialogCloseButton
          label={t('featureUi.transcriptSharing.close')}
          onClick={close}
          disabled={isSending}
        />
      </Header>
      {phase.kind === 'edit' && (
        <div className={css.TabBar}>
          <div
            role="tablist"
            aria-label={t('featureUi.transcriptSharing.excerpts')}
            className={`${Segments} ${css.Tabs}`}
          >
            {drafts.map((item, index) => (
              <button
                key={item.id}
                id={tabId(item.id)}
                type="button"
                role="tab"
                aria-selected={item.id === activeId}
                aria-controls={`${baseId}-editor`}
                tabIndex={item.id === activeId ? 0 : -1}
                className={`${Segment} ${css.Tab}`}
                {...ownDirectionLine}
                onClick={() => setActiveId(item.id)}
                onKeyDown={(event) => switchTab(event, index)}
              >
                {item.title.trim() ||
                  t('featureUi.transcriptSharing.excerptTitle', { number: item.id })}
              </button>
            ))}
          </div>
          <Button
            type="button"
            size="300"
            variant="Secondary"
            fill="Soft"
            onClick={() => {
              const id = nextId.current;
              nextId.current += 1;
              setDrafts((previous) => addExcerptDraft(t, previous, id));
              setActiveId(id);
            }}
          >
            {t('featureUi.transcriptSharing.addExcerpt')}
          </Button>
          {drafts.length > 1 && (
            <Button
              type="button"
              size="300"
              variant="Secondary"
              fill="Soft"
              onClick={() => {
                const remaining = removeExcerptDraft(drafts, activeId);
                const next = remaining[Math.max(0, activeIndex - 1)]!;
                setDrafts(remaining);
                setActiveId(next.id);
                document.getElementById(tabId(next.id))?.focus();
              }}
            >
              {t('featureUi.transcriptSharing.removeExcerpt')}
            </Button>
          )}
        </div>
      )}
      <SheetScrollArea scrollRef={scroll}>
        <div className={css.Body}>
          {phase.kind === 'edit' ? (
            <div role="tabpanel" id={`${baseId}-editor`} aria-labelledby={activeTabId}>
              <ExcerptEditor
                key={activeId}
                mx={mx}
                sourceRoom={sourceRoom}
                transcript={sessionTranscript}
                drafts={drafts}
                draft={draft}
                onEdit={edit}
                rooms={rooms}
                sourceEncrypted={sourceEncrypted}
              />
            </div>
          ) : (
            <>
              {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keep a tab stop for the focus trap while sending disables every button. */}
              <h3 ref={phaseHeading} tabIndex={isSending ? 0 : -1}>
                {t('featureUi.transcriptSharing.confirmHint')}
              </h3>
              {sessionTranscript.moreTurns !== undefined && (
                <Text as="p" size="T200">
                  {t('featureUi.transcriptSharing.missingTurns', {
                    count: sessionTranscript.moreTurns,
                  })}
                </Text>
              )}
              {phase.items.map((item) => {
                const result = delivery[item.id];
                return (
                  <section key={item.id} className={`${SheetRow} ${css.Stack}`}>
                    <Text as="h4" size="H6">
                      {t('featureUi.transcriptSharing.destination')}:{' '}
                      <ShareRoomLabel room={item.room} />
                    </Text>
                    <ExcerptPreview content={item.content} />
                    <div className={css.Controls}>
                      <Text as="p" size="T200" role="status">
                        {phase.kind === 'confirm' && confirmErrors?.get(item.id)}
                        {result?.status === 'sending' && t('featureUi.transcriptSharing.sending')}
                        {result?.status === 'sent' && t('featureUi.transcriptSharing.sent')}
                        {result?.status === 'failed' && translateShareError(t, result.error)}
                      </Text>
                      {result?.status === 'sent' && routed && (
                        <OpenRoom
                          roomId={item.room.roomId}
                          eventId={result.eventId}
                          close={close}
                          disabled={isSending}
                        />
                      )}
                    </div>
                  </section>
                );
              })}
            </>
          )}
        </div>
      </SheetScrollArea>
      <div className={`${SheetFooter} ${css.Footer}`}>
        {phase.kind === 'edit' ? (
          <>
            <Text as="p" size="T200">
              {t('featureUi.transcriptSharing.reviewHint')}
            </Text>
            <Button type="button" variant="Primary" disabled={!canReview} onClick={prepareReview}>
              {t('featureUi.transcriptSharing.review')}
            </Button>
          </>
        ) : phase.kind === 'confirm' ? (
          <>
            <Button
              type="button"
              variant="Secondary"
              fill="Soft"
              onClick={() => setPhase({ kind: 'edit' })}
            >
              {t('featureUi.transcriptSharing.back')}
            </Button>
            <Button
              type="button"
              variant="Primary"
              disabled={Boolean(confirmErrors?.size)}
              onClick={() => void deliver(phase.items)}
            >
              {t('featureUi.transcriptSharing.confirm')}
            </Button>
          </>
        ) : (
          failed.length > 0 && (
            <Button
              type="button"
              variant="Primary"
              disabled={isSending}
              onClick={() => void deliver(phase.items, failed)}
            >
              {t('featureUi.transcriptSharing.retry')}
            </Button>
          )
        )}
      </div>
    </Modal500>
  );
}

export default function CallTranscriptShareDialog(props: DialogProps) {
  const mx = useMatrixClient();
  const [originalClient] = useState(mx);
  const { requestClose } = props;
  useEffect(() => {
    if (mx !== originalClient) requestClose();
  }, [mx, originalClient, requestClose]);
  if (mx !== originalClient) return null;
  return <ShareDialogSession key={props.sourceRoom.roomId} mx={mx} {...props} />;
}
