import { useTranslation } from 'react-i18next';
import { Fragment, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { Avatar, Text } from 'folds';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { UserAvatar } from '../../avatars/UserAvatar';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { getMemberAvatarMxc } from '../../matrix/room';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { ActionDialog } from '../../ui/ActionDialog';
import { KitButton } from '../../ui/kit/Button';
import { SheetActions } from '../../ui/kit/PropertyList';
import type { ParsedPollStart } from '../../event-store/polls/pollTypes';
import { parsePollStartContent } from '../../event-store/polls/pollProtocol';
import { canClosePoll, canEditPoll, canVoteInPoll } from '../../event-store/polls/pollTally';
import { sendPollEnd, sendPollEdit, sendPollVote } from '../../event-store/polls/pollActions';
import { usePollState } from '../../event-store/polls/usePollState';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { PollEditorDialog } from './PollEditorDialog';
import * as css from './PollCard.css';

type PollCardProps = {
  mEvent: MatrixEvent;
  content: Record<string, unknown>;
  roomId?: string;
  edited?: boolean;
  readOnly?: boolean;
  pendingSend?: boolean;
  failedSend?: boolean;
};

const memberName = (id: string, room: Room) => room.getMember(id)?.name ?? id;
const ARROW_STEP = new Map([
  ['ArrowRight', 1],
  ['ArrowDown', 1],
  ['ArrowLeft', -1],
  ['ArrowUp', -1],
]);

export function PollCard({
  mEvent,
  content,
  roomId,
  edited = false,
  readOnly = false,
  pendingSend = false,
  failedSend = false,
}: PollCardProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const viewerId = mx.getUserId() ?? undefined;
  const eventRoomId = mEvent.getRoomId() ?? roomId;
  const room = eventRoomId ? (mx.getRoom(eventRoomId) ?? undefined) : undefined;
  const authenticateMedia = useMediaAuthentication();
  const parsed = useMemo(() => parsePollStartContent(content), [content]);
  const { results, responsesLoaded, loadFailed, retry, voteUnconfirmed, votePending, endPending } =
    usePollState(mx, room, mEvent, parsed, viewerId);
  const [voteFailed, setVoteFailed] = useState(false);
  const [endFailed, setEndFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [votersOpen, setVotersOpen] = useState(false);
  const votersId = useId();
  const pollId = mEvent.getId();
  if (!room || !parsed || !results) {
    return (
      <section className={css.Card} aria-label={t('featureUi.polls.poll')}>
        <p className={css.Warning}>{t('featureUi.polls.unavailable')}</p>
      </section>
    );
  }
  const permission = {
    rootEvent: mEvent,
    room,
    viewerId,
    results,
    readOnly: readOnly || pendingSend || failedSend,
  };
  const historyReady = responsesLoaded && !loadFailed;
  const canVote = historyReady && canVoteInPoll(permission);
  const canEdit = !voteUnconfirmed && canEditPoll({ ...permission, responsesLoaded, loadFailed });
  const mayClose = canClosePoll(permission);
  const canClose = historyReady && mayClose;
  const multi = parsed.maxSelections > 1;
  const selected = results.myAnswers;
  const showIncomplete = results.undecryptableCount > 0 || loadFailed;
  const submitVote = async (answers: string[]) => {
    if (!pollId || !canVote) return;
    setVoteFailed(false);
    try {
      await sendPollVote(mx, room, pollId, answers);
    } catch {
      setVoteFailed(true);
    }
  };
  const choose = (answerId: string) => {
    if (!canVote || votePending) return;
    if (!multi) {
      if (!selected.includes(answerId)) void submitVote([answerId]);
      return;
    }
    if (selected.includes(answerId)) void submitVote(selected.filter((id) => id !== answerId));
    else if (selected.length < parsed.maxSelections) void submitVote([...selected, answerId]);
  };
  const arrowVote = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (multi || !canVote || votePending) return;
    const offset = ARROW_STEP.get(event.key);
    if (!offset) return;
    event.preventDefault();
    const next = (index + offset + parsed.answers.length) % parsed.answers.length;
    event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
    const answer = parsed.answers[next];
    if (answer) choose(answer.id);
  };
  const closePoll = async () => {
    if (!pollId || !canClose) return;
    setEndFailed(false);
    try {
      await sendPollEnd(mx, room, pollId);
      setConfirmEnd(false);
    } catch {
      setEndFailed(true);
    }
  };
  const saveEdit = async (draft: ParsedPollStart) => {
    await sendPollEdit(mx, room, mEvent, draft);
    setEditing(false);
  };
  const rows = parsed.answers.map((answer) => ({
    answer,
    tally: results.showResults ? results.answers.find((row) => row.id === answer.id) : undefined,
  }));

  return (
    <>
      <section
        className={css.Card}
        aria-label={t('featureUi.polls.poll')}
        data-poll-card
        data-poll-ended={results.isEnded}
      >
        <header className={css.Head}>
          <h3 className={css.Question} {...ownDirectionLine}>
            {revealDirectionControls(parsed.question)}
          </h3>
          <div className={css.Meta}>
            <span className={css.Badge}>
              {parsed.maxSelections === 1
                ? t('featureUi.polls.singleChoice')
                : t('featureUi.polls.upToChoices', { count: parsed.maxSelections })}
            </span>
            {results.isEnded && <span className={css.Badge}>{t('featureUi.polls.ended')}</span>}
            {edited && <span className={css.Badge}>{t('featureUi.polls.edited')}</span>}
          </div>
        </header>
        <div
          className={css.Options}
          role={multi ? 'group' : 'radiogroup'}
          aria-label={t('featureUi.polls.pollAnswers')}
        >
          {rows.map(({ answer, tally }, index) => {
            const isSelected = selected.includes(answer.id);
            const isWinner = results.isEnded && results.winnerIds.includes(answer.id);
            const atLimit = multi && selected.length >= parsed.maxSelections && !isSelected;
            const labelId = `${votersId}-answer-${index}`;
            return (
              // eslint-disable-next-line mindroom/no-raw-button -- The poll option owns the tally bar and radio or checkbox focus model.
              <button
                key={answer.id}
                type="button"
                className={`${css.Option} ${isSelected ? css.Selected : ''} ${isWinner ? css.Winner : ''}`}
                role={multi ? 'checkbox' : 'radio'}
                aria-checked={isSelected}
                aria-disabled={!canVote || atLimit || votePending}
                aria-labelledby={labelId}
                aria-describedby={tally ? `${labelId}-count` : undefined}
                disabled={!canVote || atLimit}
                tabIndex={multi || isSelected || (!selected.length && index === 0) ? undefined : -1}
                onKeyDown={(event) => arrowVote(event, index)}
                onClick={() => choose(answer.id)}
              >
                {tally && (
                  <span
                    aria-hidden="true"
                    className={css.Bar}
                    style={{ inlineSize: `${tally.percent}%` }}
                  />
                )}
                <span className={css.OptionText} id={labelId} {...ownDirectionLine}>
                  {revealDirectionControls(answer.text)}
                </span>
                {tally && (
                  <span className={css.Tally} id={`${labelId}-count`}>
                    {t('featureUi.polls.tally', {
                      count: tally.count,
                      percent: Math.round(tally.percent),
                    })}
                    {isWinner && <> · {t('featureUi.polls.winner')}</>}
                  </span>
                )}
                {tally && tally.voters.length > 0 && (
                  <span className={css.VoterAvatars} aria-hidden="true">
                    {tally.voters.slice(0, 3).map((userId) => {
                      const mxc = getMemberAvatarMxc(room, userId);
                      return (
                        <Avatar key={userId} className={css.Avatar} size="200" radii="Pill">
                          <UserAvatar
                            userId={userId}
                            alt=""
                            src={
                              mxc
                                ? (mxcUrlToHttp(mx, mxc, authenticateMedia, 36, 36, 'crop') ??
                                  undefined)
                                : undefined
                            }
                            renderFallback={() => (
                              <Text as="span" size="T200">
                                {memberName(userId, room).slice(0, 1).toUpperCase()}
                              </Text>
                            )}
                          />
                        </Avatar>
                      );
                    })}
                  </span>
                )}
                {isSelected && <span className={css.Tally}>✓</span>}
              </button>
            );
          })}
        </div>
        {parsed.kind === 'undisclosed' && !results.isEnded && (
          <p className={css.Status}>{t('featureUi.polls.hiddenResults')}</p>
        )}
        {isConfirmedMatrixEventId(pollId) &&
          !pendingSend &&
          !failedSend &&
          !mEvent.isRedacted() &&
          !responsesLoaded &&
          !loadFailed && (
            <p className={css.Status} role="status">
              {t('featureUi.polls.loading')}
            </p>
          )}
        {showIncomplete && (
          <div className={css.Warning} role="status">
            {t('featureUi.polls.incomplete')}{' '}
            {loadFailed && (
              <KitButton className={css.ActionButton} onClick={retry}>
                {t('featureUi.polls.retry')}
              </KitButton>
            )}
          </div>
        )}
        {voteFailed && (
          <p className={css.Error} role="alert">
            {t('featureUi.polls.voteError')}
          </p>
        )}

        <footer className={css.Actions}>
          {canVote && selected.length > 0 && (
            <KitButton
              className={css.ActionButton}
              disabled={votePending}
              onClick={() => void submitVote([])}
            >
              {t('featureUi.polls.removeVote')}
            </KitButton>
          )}
          {results.showResults && results.totalVoters > 0 && (
            <KitButton
              className={css.ActionButton}
              data-message-disclosure-toggle=""
              aria-expanded={votersOpen}
              aria-controls={votersId}
              onClick={() => setVotersOpen((value) => !value)}
            >
              {votersOpen ? t('featureUi.polls.hideVoters') : t('featureUi.polls.viewVoters')}
            </KitButton>
          )}
          {canEdit && (
            <KitButton className={css.ActionButton} onClick={() => setEditing(true)}>
              {t('featureUi.polls.editTitle')}
            </KitButton>
          )}
          {mayClose && (
            <KitButton
              className={css.ActionButton}
              disabled={!canClose}
              onClick={() => {
                setEndFailed(false);
                setConfirmEnd(true);
              }}
            >
              {t('featureUi.polls.closePoll')}
            </KitButton>
          )}
          {votePending && (
            <span className={css.Status} role="status">
              {t('featureUi.polls.sendingVote')}
            </span>
          )}
          {endPending && (
            <span className={css.Status} role="status">
              {t('featureUi.polls.closing')}
            </span>
          )}
        </footer>
        {votersOpen && results.showResults && (
          <div
            id={votersId}
            className={css.VoterList}
            role="region"
            aria-label={t('featureUi.polls.viewVoters')}
          >
            {rows.map(({ answer, tally }) => (
              <div className={css.VoterGroup} key={answer.id}>
                <strong {...ownDirectionLine}>{revealDirectionControls(answer.text)}:</strong>{' '}
                {tally?.voters.length ? (
                  tally.voters.map((id, index) => (
                    <Fragment key={id}>
                      {index > 0 && ', '}
                      <span {...ownDirectionLine}>
                        {revealDirectionControls(memberName(id, room))}
                      </span>
                    </Fragment>
                  ))
                ) : (
                  <span>{t('featureUi.polls.noVoters')}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
      {editing && (
        <PollEditorDialog
          mode="edit"
          initial={parsed}
          disabledReason={!canEdit ? t('featureUi.polls.cannotEdit') : undefined}
          onClose={() => setEditing(false)}
          onSubmit={saveEdit}
        />
      )}
      {confirmEnd && (
        <ActionDialog
          label={t('featureUi.polls.closePollTitle')}
          onClose={() => setConfirmEnd(false)}
          busy={endPending}
        >
          <p>{t('featureUi.polls.closePollDescription')}</p>
          {endFailed && (
            <p className={css.Error} role="alert">
              {t('featureUi.polls.closeError')}
            </p>
          )}
          <SheetActions layout="stacked">
            <KitButton
              tone="critical"
              fill="Solid"
              disabled={endPending || !canClose}
              onClick={() => void closePoll()}
            >
              {t('featureUi.polls.closePoll')}
            </KitButton>
            <KitButton tone="neutral" disabled={endPending} onClick={() => setConfirmEnd(false)}>
              {t('featureUi.polls.cancel')}
            </KitButton>
          </SheetActions>
        </ActionDialog>
      )}
    </>
  );
}
