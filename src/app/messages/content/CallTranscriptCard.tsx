import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EventType, type MatrixClient, type Room, type RoomMember } from 'matrix-js-sdk';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { Avatar, Icon, Icons, Text } from 'folds';
import { UserAvatar } from '../../avatars/UserAvatar';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomMembers } from '../../matrix/hooks/useRoomMembers';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { getMemberAvatarMxc, getMemberDisplayName } from '../../matrix/room';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import {
  callTranscriptSpeakersTrusted,
  clipTurnText,
  groupCallTranscriptTurns,
  hasCallTranscriptNotes,
  speakerMemberships,
  type CallTranscript,
  type CallTranscriptGroup,
} from '../../matrix/protocol/callTranscript';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { remoteSpeakerLabel } from '../../calls/transcription/remoteSpeakerLabel';
import { useExternalCallTitle } from '../../calls/transcription/useExternalCallTitle';
import { formatCallDuration, formatCallOffset } from '../../lib/time';
import { nameInitials } from '../../lib/common';
import { ownDirectionLine, textDirection } from '../../ui/directional';
import { LoneTouchTarget } from '../../ui/styles/TouchTarget.css';
import { renderTextWithLatex } from '../html/react-custom-html-parser';
import { CallTranscriptActions } from './CallTranscriptActions';
import * as css from './CallTranscriptCard.css';

type CallTranscriptCardProps = {
  transcript: CallTranscript;
  /** Who posted the message: the agent whose call it was. */
  sender: string | undefined;
  /** The room whose members name the speakers. */
  roomId?: string;
  eventId?: string;
  /** The card may be rendered from a sidecar preview; that preview cannot supply actions. */
  partialPreview?: boolean;
  /**
   * The message as it renders without the card, shown while the transcript names a speaker the
   * card may not (`callTranscriptSpeakersTrusted`). For a call between people it is the call's
   * notes, which the card shows as its text.
   */
  fallback: ReactNode;
  /** A search's matches: they are marked, and a transcript with one starts open. */
  highlightRegex?: RegExp;
  linkifyOpts: LinkifyOpts;
};

const NOBODY: ReadonlySet<string> = new Set();

/**
 * Speakers of a call between people whom the room's members leave out (lazy loading skips who
 * left), as the room's state on the server has them: those who were in the room, and joined, left
 * or were banned since. Asked only for a transcript MindRoom's agent posted.
 */
const useSpeakersFromServer = (
  client: MatrixClient,
  transcript: CallTranscript,
  sender: string | undefined,
  roomId: string | undefined,
  members: RoomMember[]
): ReadonlySet<string> => {
  const { callId, turns } = transcript;
  const trustVersion = useAgentTrustVersion(roomId);
  const unlistedKey = useMemo(() => {
    void trustVersion;
    const viewer = client.getUserId();
    const posted = isTrustedMindroomAgent(sender, viewer, roomId);
    if (callId === undefined || !posted) return '';
    const listed = new Set(members.map((member) => member.userId));
    const speakers = new Set(turns.map((turn) => turn.sender));
    return [...speakers]
      .filter((userId) => !listed.has(userId) && !isTrustedMindroomAgent(userId, viewer, roomId))
      .sort()
      .join('\0');
  }, [callId, client, members, roomId, sender, trustVersion, turns]);
  const lookup = useMemo(
    () => (roomId && unlistedKey ? { client, roomId, callId, unlistedKey } : undefined),
    [client, roomId, callId, unlistedKey]
  );
  const [found, setFound] = useState<{
    lookup: NonNullable<typeof lookup>;
    members: ReadonlySet<string>;
  }>();
  useEffect(() => {
    if (!lookup) return undefined;
    let current = true;
    const counted = speakerMemberships({ callId: lookup.callId });
    const asked = lookup.unlistedKey.split('\0').map((userId) =>
      lookup.client.getStateEvent(lookup.roomId, EventType.RoomMember, userId).then(
        (content) => (counted.has(String(content.membership)) ? [userId] : []),
        () => []
      )
    );
    void Promise.all(asked).then((answers) => {
      if (current) setFound({ lookup, members: new Set(answers.flat()) });
    });
    return () => {
      current = false;
    };
  }, [lookup]);
  // Old server answers cannot validate speakers while a new lookup is pending.
  return found && found.lookup === lookup ? found.members : NOBODY;
};

const matchesAny = (regex: RegExp, texts: readonly string[]): boolean => {
  const once = new RegExp(regex.source, regex.flags.replace('g', ''));
  return texts.some((text) => once.test(text));
};

type TurnTextProps = {
  text: string;
  highlightRegex?: RegExp;
  linkifyOpts: LinkifyOpts;
};

/**
 * One turn's words, in their own direction. A long turn (a speaker's words merge into one) shows
 * its start, then a button for the rest; it starts whole when a search matched it.
 */
function TurnText({ text, highlightRegex, linkifyOpts }: TurnTextProps) {
  const { t } = useTranslation();
  const textId = useId();
  const preview = useMemo(() => clipTurnText(text), [text]);
  const [whole, setWhole] = useState(
    () => !!highlightRegex && preview.clipped && matchesAny(highlightRegex, [text])
  );
  const shown = whole || !preview.clipped ? text : preview.text;
  return (
    <>
      <Text
        id={textId}
        as="p"
        size="T300"
        className={css.Text}
        data-call-transcript-text=""
        dir={textDirection(text) ?? 'auto'}
      >
        {renderTextWithLatex(shown, { linkify: true, linkifyOpts, highlightRegex })}
      </Text>
      {preview.clipped && (
        // eslint-disable-next-line mindroom/no-raw-button -- Transcript More keeps its independent touch target below clipped turn text.
        <button
          type="button"
          className={`${css.More} ${LoneTouchTarget}`}
          data-message-disclosure-toggle=""
          aria-expanded={whole}
          aria-controls={textId}
          data-call-transcript-more=""
          onClick={() => setWhole((open) => !open)}
        >
          {whole ? t('mindroomUi.notices.showLess') : t('mindroomUi.notices.showMore')}
        </button>
      )}
    </>
  );
}

type GroupProps = {
  group: CallTranscriptGroup;
  room: Room | null;
  highlightRegex?: RegExp;
  linkifyOpts: LinkifyOpts;
};

/**
 * One speaker's run of turns: their avatar and name as the room knows them, beside it when they
 * began to speak in the call (when the transcript says), then the text.
 */
function TranscriptGroup({ group, room, highlightRegex, linkifyOpts }: GroupProps) {
  const client = useMatrixClient();
  const authenticatedMedia = useMediaAuthentication();
  const { t } = useTranslation();
  const { sender, speaker, remoteSpeaker, texts, offsetSeconds } = group;
  const others = speaker === 'others';
  const name = others
    ? remoteSpeakerLabel(t, remoteSpeaker)
    : ((room && getMemberDisplayName(room, sender)) ?? getMxIdLocalPart(sender) ?? sender);
  const avatarMxc = room && !others ? getMemberAvatarMxc(room, sender) : undefined;
  const avatarSrc = avatarMxc
    ? (mxcUrlToHttp(client, avatarMxc, authenticatedMedia, 48, 48, 'crop') ?? undefined)
    : undefined;

  return (
    <li
      className={css.Group}
      data-call-transcript-group=""
      data-user-id={others ? undefined : sender}
    >
      {/* The name follows; the avatar only decorates the group. */}
      <Avatar
        className={css.Avatar}
        size="200"
        radii="Pill"
        aria-hidden
        data-call-transcript-avatar=""
      >
        {others ? (
          <Icon size="50" src={Icons.User} />
        ) : (
          <UserAvatar
            alt=""
            userId={sender}
            src={avatarSrc}
            renderFallback={() => (
              <Text as="span" size="L400">
                {nameInitials(name)}
              </Text>
            )}
          />
        )}
      </Avatar>
      <div className={css.GroupBody}>
        <div className={css.NameLine}>
          <Text
            as="span"
            size="T300"
            truncate
            className={css.Name}
            data-call-transcript-name=""
            {...ownDirectionLine}
          >
            {name}
          </Text>
          {offsetSeconds !== undefined && (
            <Text
              as="span"
              size="T200"
              priority="300"
              className={css.Time}
              data-call-transcript-time=""
            >
              <time dateTime={`PT${offsetSeconds}S`}>{formatCallOffset(offsetSeconds)}</time>
            </Text>
          )}
        </div>
        {texts.map((text, index) => (
          <TurnText
            // Turns never move within a group, so their place is their identity.
            // eslint-disable-next-line react/no-array-index-key
            key={index}
            text={text}
            highlightRegex={highlightRegex}
            linkifyOpts={linkifyOpts}
          />
        ))}
      </div>
    </li>
  );
}

/**
 * A finished voice call (`io.mindroom.call_transcript`) on one row: the phone icon, "Voice call"
 * and how long it lasted, then at the row's end the transcript's button, which says how many
 * turns it holds. Open, the transcript reads like a chat below the row: each run of turns by one
 * speaker under their avatar and name. A call between people says "Call", with its notes (the
 * message's body) between the row and the transcript, and past the card's limits a line under its
 * first turns says how many more there are.
 */
export function CallTranscriptCard({
  transcript,
  sender,
  roomId,
  eventId,
  partialPreview,
  fallback,
  highlightRegex,
  linkifyOpts,
}: CallTranscriptCardProps) {
  const { t, i18n } = useTranslation();
  const language = useAppLanguageCode();
  const client = useMatrixClient();
  const headerId = useId();
  const turnsId = useId();
  const toggleLabelId = useId();
  const toggleCountId = useId();
  const { durationSeconds, turns, callId, moreTurns } = transcript;
  const externalTitle = useExternalCallTitle(transcript);
  // A call between people: the message's body is its notes, not the transcript again; without a
  // notes model it is only the summary the row already gives.
  const peopleCall = callId !== undefined;
  const withNotes = hasCallTranscriptNotes(transcript);
  const [open, setOpen] = useState(
    () =>
      !!highlightRegex &&
      matchesAny(
        highlightRegex,
        turns.map((turn) => turn.text)
      )
  );
  const toggleRef = useRef<HTMLButtonElement>(null);
  const turnsRef = useRef<HTMLOListElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, turnsRef);
  const groups = useMemo(() => groupCallTranscriptTurns(turns), [turns]);
  const room = roomId ? client.getRoom(roomId) : null;
  // The room's members load in the background; a speaker who joins them later is trusted then.
  const members = useRoomMembers(client, roomId ?? '');
  const fromServer = useSpeakersFromServer(client, transcript, sender, roomId, members);
  const trustVersion = useAgentTrustVersion(roomId);
  const trusted = useMemo(() => {
    void trustVersion;
    const counted = speakerMemberships(transcript);
    const speakers = new Set(
      members
        .filter(({ membership }) => membership !== undefined && counted.has(membership))
        .map((member) => member.userId)
    );
    return callTranscriptSpeakersTrusted(
      transcript,
      sender,
      client.getUserId() ?? undefined,
      (userId) => speakers.has(userId) || fromServer.has(userId),
      room ?? roomId
    );
  }, [client, fromServer, members, room, roomId, sender, transcript, trustVersion]);
  if (!trusted) return <>{fallback}</>;

  return (
    // The card is the interface's, so it keeps the interface's direction inside a message body
    // that reads the other way (a long transcript renders inside its preview's text).
    <div
      className={css.CallCard}
      role="group"
      aria-labelledby={headerId}
      dir={i18n.dir()}
      data-call-transcript=""
    >
      <div className={css.Row}>
        <div id={headerId} className={css.Header} data-call-transcript-header="">
          <span className={css.IconSlot}>
            <Icon size="100" src={Icons.Phone} aria-hidden />
          </span>
          <Text as="span" size="T300" className={`${css.Label} ${css.Title}`}>
            {externalTitle ??
              t(
                peopleCall
                  ? 'featureUi.calls.transcript.callTitle'
                  : 'featureUi.calls.transcript.title'
              )}
          </Text>
          <Text as="span" size="T300" priority="300" className={css.Label}>
            {formatCallDuration(durationSeconds, language)}
          </Text>
        </div>
        {/* Named "Transcript, N turns"; only the count shows, beside the call it belongs to. */}
        {/* eslint-disable-next-line mindroom/no-raw-button -- The count and chevron form the measured fold trigger with an enlarged hit area. */}
        <button
          ref={toggleRef}
          type="button"
          className={`${css.Toggle} ${LoneTouchTarget}`}
          data-message-disclosure-toggle=""
          aria-expanded={open}
          aria-controls={turnsId}
          aria-labelledby={`${toggleLabelId} ${toggleCountId}`}
          onClick={() => {
            if (!open) armReveal();
            setOpen((shown) => !shown);
          }}
        >
          <span id={toggleLabelId} hidden>
            {t('featureUi.calls.transcript.transcript')}
          </span>
          <Text as="span" size="T300" id={toggleCountId} className={css.Label}>
            {t('featureUi.calls.transcript.turns', { count: turns.length + (moreTurns ?? 0) })}
          </Text>
          <span className={css.IconSlot}>
            <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} aria-hidden />
          </span>
        </button>
      </div>
      {withNotes && (
        <div className={css.Notes} data-call-transcript-notes="">
          {fallback}
        </div>
      )}
      {open && (
        <ol ref={turnsRef} id={turnsId} className={css.Turns}>
          {groups.map((group) => (
            <TranscriptGroup
              key={group.index}
              group={group}
              room={room}
              highlightRegex={highlightRegex}
              linkifyOpts={linkifyOpts}
            />
          ))}
        </ol>
      )}
      {open && moreTurns !== undefined && (
        <Text as="p" size="T200" priority="300" data-call-transcript-more-turns="">
          {t('featureUi.calls.transcript.moreTurns', { count: moreTurns })}
        </Text>
      )}
      {open && room !== null && turns.length > 0 && moreTurns === undefined && !partialPreview && (
        <CallTranscriptActions
          room={room}
          transcript={transcript}
          eventId={eventId}
          sender={sender}
        />
      )}
    </div>
  );
}
