import { Fragment, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { Avatar, Icon, Icons, Text } from 'folds';
import { textDirection } from '../../ui/directional';
import { useResizeObserver } from '../../lib/hooks/useResizeObserver';
import { getSenderName } from '../../matrix/room';
import { NameWithUserId } from '../../matrix/NameWithUserId';
import { CallMemberAvatar } from '../CallTile';
import type { TranscriptLine } from './api';
import { remoteSpeakerLabel } from './remoteSpeakerLabel';
import type { LiveTranscript } from './transcriptionState';
import { useExternalCallTitle } from './useExternalCallTitle';
import type { LiveTranscriptView } from './useLiveTranscript';
import * as panelCss from '../CallPanel.css';
import * as css from './LiveTranscriptPanel.css';

export const GAP_KEYS = {
  paused: 'featureUi.calls.transcription.gap.paused',
  'not-transcribed': 'featureUi.calls.transcription.gap.notTranscribed',
} as const;

/**
 * A run of speech by one person, its lines the parts of one text (each but the first with what
 * joins it on), or a gap.
 */
type Item =
  | {
      kind: 'speech';
      key: string;
      userId: string;
      others: boolean;
      remoteSpeaker: number | undefined;
      parts: Array<{ id: string; text: string }>;
    }
  | { kind: 'gap'; key: string; reason: keyof typeof GAP_KEYS };

/**
 * Speech-to-text can end a line mid-sentence, so the next one may start with punctuation, which
 * joins without a space; as MindRoom joins them in the transcript it posts (`spoken_continuation`).
 */
const GLUED = /^[,.;:!?…)\]}]/;
const joined = (next: string): string => (GLUED.test(next) ? next : ` ${next}`);

/**
 * Consecutive speech by one person as one text under one name, gaps apart, as the transcript
 * MindRoom posts after the call joins it. Not to the letter: the posted transcript of an agent
 * call keeps apart two of a speaker's pieces that another's speech arrived between.
 */
const groupLines = (lines: readonly TranscriptLine[]): Item[] =>
  lines.reduce<Item[]>((items, line) => {
    if (line.kind === 'gap') {
      items.push({ kind: 'gap', key: line.id, reason: line.reason });
      return items;
    }
    const last = items[items.length - 1];
    const { id, userId, speaker, remoteSpeaker, text } = line;
    const others = speaker === 'others';
    if (
      last?.kind === 'speech' &&
      last.userId === userId &&
      last.others === others &&
      last.remoteSpeaker === remoteSpeaker
    ) {
      last.parts.push({ id, text: joined(text) });
    } else {
      items.push({ kind: 'speech', key: id, userId, others, remoteSpeaker, parts: [{ id, text }] });
    }
    return items;
  }, []);

/**
 * Who is in the call, by their avatar and name; the user ID follows a name until the room's members
 * are loaded (`getSenderName`), so nobody passes for someone else.
 */
function Members({ room, live }: { room: Room; live: LiveTranscript }) {
  const { t } = useTranslation();
  const members = live.call?.members ?? [];
  return (
    <ul className={css.Members} aria-label={t('featureUi.calls.transcription.inCall')}>
      {members.map((userId) => (
        <li key={userId} className={css.Member}>
          <CallMemberAvatar room={room} userId={userId} size="200" />
          <span className={css.NameRow} data-live-transcript-member="">
            <NameWithUserId name={getSenderName(room, userId)} userId={userId} size="T300" />
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * What was said so far: each run of speech under its speaker, and the gaps. The log is there
 * before anyone speaks, so screen readers announce the first line too.
 */
function Lines({ room, live }: { room: Room; live: LiveTranscript }) {
  const { t } = useTranslation();
  const items = useMemo(() => groupLines(live.lines), [live.lines]);
  return (
    <div role="log" aria-label={t('featureUi.calls.transcription.lines')}>
      {items.length === 0 && (
        <Text size="T300" priority="300">
          {t('featureUi.calls.transcription.nothingYet')}
        </Text>
      )}
      <ol className={css.Lines}>
        {items.map((item) =>
          item.kind === 'gap' ? (
            <li key={item.key} className={css.Gap}>
              <Text as="span" size="T200" data-live-transcript-gap="">
                {t(GAP_KEYS[item.reason])}
              </Text>
            </li>
          ) : (
            <li key={item.key} className={css.Group}>
              {item.others ? (
                <Avatar size="200" radii="Pill" aria-hidden>
                  <Icon size="50" src={Icons.User} />
                </Avatar>
              ) : (
                <CallMemberAvatar room={room} userId={item.userId} size="200" />
              )}
              <div className={css.GroupBody}>
                <span className={css.NameRow} data-live-transcript-name="">
                  {item.others ? (
                    <Text as="span" size="T300" className={css.Name}>
                      {remoteSpeakerLabel(t, item.remoteSpeaker)}
                    </Text>
                  ) : (
                    <NameWithUserId
                      name={getSenderName(room, item.userId)}
                      userId={item.userId}
                      size="T300"
                      className={css.Name}
                    />
                  )}
                </span>
                <Text
                  as="p"
                  size="T300"
                  className={css.Text}
                  data-live-transcript-text=""
                  dir={textDirection(item.parts.map(({ text }) => text).join('')) ?? 'auto'}
                >
                  {/* Each part its own text node: a new one leaves the reader's selection be. */}
                  {item.parts.map(({ id, text }) => (
                    <Fragment key={id}>{text}</Fragment>
                  ))}
                </Text>
              </div>
            </li>
          )
        )}
      </ol>
    </div>
  );
}

type BodyProps = {
  room: Room;
  /** The room's live call, as `useLiveTranscript` reads it. */
  view: Pick<LiveTranscriptView, 'state' | 'live'>;
  /** The scrolling box's class: the side panel's body, or the window's transcript pane. */
  className: string;
  /** Who is in the call shows too (the window's stage shows them already). */
  members?: boolean;
  /**
   * Names the scrolling box and makes it a stop for Tab, so it takes the focus and the keys that
   * scroll it (the window, where the call's row hands it the focus); the side panel names itself.
   */
  label?: string;
};

/**
 * The live transcript itself, in the room's side panel and in the floating call window alike: a
 * line saying the call is transcribed, who is in it, and what each person said under their name,
 * with the gaps; or why there is nothing to show. It scrolls, newest at the bottom.
 */
export function LiveTranscriptBody({ room, view, className, members = true, label }: BodyProps) {
  const { t } = useTranslation();
  const { state, live } = view;
  const call = live?.call;
  const externalTitle = useExternalCallTitle(call);

  // The end stays in view while the reader is there: when new lines come, and when the box
  // changes size (a divider moved, the window resized, another layout), which can hide the end
  // without a scroll event.
  const bodyRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  /** Where the box was scrolled to keep the end in view, until the reader scrolls elsewhere. */
  const pinnedTop = useRef<number>(undefined);
  const keepEnd = useCallback(() => {
    const body = bodyRef.current;
    if (!body || !atEnd.current) return;
    body.scrollTop = body.scrollHeight;
    pinnedTop.current = body.scrollTop;
  }, []);
  const lineCount = live?.lines.length ?? 0;
  useLayoutEffect(() => keepEnd(), [keepEnd, lineCount]);
  const getBody = useCallback(() => bodyRef.current, []);
  useResizeObserver(keepEnd, getBody);

  let content;
  if (state === 'unavailable' && !live) {
    // Nothing could be read yet: the notice says all there is.
    content = null;
  } else if (state === 'not-transcribed') {
    content = (
      <Text size="T300" priority="300">
        {t('featureUi.calls.transcription.notTranscribed')}
      </Text>
    );
  } else if (state === 'loading') {
    content = (
      <Text size="T300" priority="300">
        {t('featureUi.calls.panel.connecting')}
      </Text>
    );
  } else if (!live || !call) {
    content = (
      <Text size="T300" priority="300">
        {t('featureUi.calls.transcription.noCall')}
      </Text>
    );
  } else {
    content = (
      <>
        <div className={css.Transcribed}>
          <Icon size="100" src={Icons.Info} aria-hidden />
          <Text size="T300">{externalTitle ?? t('featureUi.calls.transcription.transcribed')}</Text>
        </div>
        {members && call.source !== 'external' && <Members room={room} live={live} />}
        <Lines room={room} live={live} />
      </>
    );
  }

  return (
    // Named, the box is a stop for Tab in every browser (Chromium and Firefox make one of any box
    // that scrolls), so the keys that scroll it reach it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <div
      ref={bodyRef}
      className={className}
      role={label ? 'group' : undefined}
      aria-label={label}
      tabIndex={label ? 0 : undefined}
      onScroll={({ currentTarget: body }) => {
        // The scroll that kept the end says nothing of the reader, and comes a frame late: a box
        // that shrank since would no longer seem to be at its end.
        if (body.scrollTop === pinnedTop.current) return;
        pinnedTop.current = undefined;
        atEnd.current = body.scrollHeight - body.scrollTop - body.clientHeight < 32;
      }}
    >
      {state === 'unavailable' && (
        <div className={panelCss.Notice} role="status">
          <Icon size="200" src={Icons.Warning} />
          <Text className={panelCss.NoticeText} size="T300">
            {t('featureUi.calls.transcription.unavailable')}
          </Text>
        </div>
      )}
      {content}
    </div>
  );
}
