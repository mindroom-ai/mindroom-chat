import { useId, useMemo, useState, type KeyboardEvent } from 'react';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { UserAvatar } from '../../avatars/UserAvatar';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { ActionDialog } from '../../ui/ActionDialog';
import type { ParsedPollStart } from '../../event-store/polls/pollTypes';
import { parsePollStartContent } from '../../event-store/polls/pollProtocol';
import { canClosePoll, canEditPoll, canVoteInPoll } from '../../event-store/polls/pollTally';
import { sendPollEnd, sendPollEdit, sendPollVote } from '../../event-store/polls/pollActions';
import { usePollState } from '../../event-store/polls/usePollState';
import { PollEditorDialog } from './PollEditorDialog';
import * as css from './PollCard.css';
import { pollStrings as s } from './pollStrings';

type PollCardProps = {
  mEvent: MatrixEvent;
  content: Record<string, unknown>;
  roomId?: string;
  edited?: boolean;
  readOnly?: boolean;
  pendingSend?: boolean;
  failedSend?: boolean;
};

const asText = (id: string, room: Room | undefined) => {
  const member = room?.getMember(id);
  return member?.name ?? id;
};

export function PollCard({
  mEvent,
  content,
  roomId,
  edited = false,
  readOnly = false,
  pendingSend = false,
  failedSend = false,
}: PollCardProps) {
  const mx = useMatrixClient();
  const viewerId = mx.getUserId() ?? undefined;
  const id = roomId ?? mEvent.getRoomId();
  const room = id ? (mx.getRoom(id) ?? undefined) : undefined;
  const authenticateMedia = useMediaAuthentication();
  const parsed = useMemo(() => parsePollStartContent(content), [content]);
  const { results, responsesLoaded, loadFailed, retry, votePending, endPending } = usePollState(
    mx,
    room,
    mEvent,
    parsed,
    viewerId
  );
  const [voteFailed, setVoteFailed] = useState(false);
  const [endFailed, setEndFailed] = useState(false);
  const [editFailed, setEditFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [votersOpen, setVotersOpen] = useState(false);
  const votersId = useId();
  const pollId = mEvent.getId();
  if (!parsed || !results) {
    return (
      <section className={css.Card} aria-label={s.poll}>
        <p className={css.Warning}>{s.unavailable}</p>
      </section>
    );
  }
  const permission = room
    ? {
        rootEvent: mEvent,
        room,
        viewerId,
        results,
        readOnly: readOnly || pendingSend || failedSend,
      }
    : undefined;
  const canVote = !!permission && canVoteInPoll(permission);
  const canEdit =
    !!permission && !votePending && canEditPoll({ ...permission, responsesLoaded, loadFailed });
  const canClose = !!permission && canClosePoll(permission);
  const multi = parsed.maxSelections > 1;
  const selected = new Set(results.myAnswers);
  const visibleResults = results.showResults && (parsed.kind !== 'undisclosed' || results.isEnded);
  const showIncomplete = results.undecryptableCount > 0 || loadFailed;
  const submitVote = async (answers: string[]) => {
    if (!room || !pollId) return;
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
      if (!selected.has(answerId)) void submitVote([answerId]);
      return;
    }
    const next = new Set(selected);
    if (next.has(answerId)) next.delete(answerId);
    else if (next.size < parsed.maxSelections) next.add(answerId);
    else return;
    void submitVote([...next]);
  };
  const arrowVote = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (multi || !canVote || votePending) return;
    const offset = ['ArrowRight', 'ArrowDown'].includes(event.key)
      ? 1
      : ['ArrowLeft', 'ArrowUp'].includes(event.key)
        ? -1
        : 0;
    if (!offset) return;
    event.preventDefault();
    const next = (index + offset + parsed.answers.length) % parsed.answers.length;
    event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
    const answer = parsed.answers[next];
    if (answer) choose(answer.id);
  };
  const closePoll = async () => {
    if (!room || !pollId) return;
    setEndFailed(false);
    try {
      await sendPollEnd(mx, room, pollId);
      setConfirmEnd(false);
    } catch {
      setEndFailed(true);
    }
  };
  const saveEdit = async (draft: ParsedPollStart) => {
    if (!room) return;
    setEditFailed(false);
    try {
      await sendPollEdit(mx, room, mEvent, draft);
      setEditing(false);
    } catch (error) {
      setEditFailed(true);
      throw error;
    }
  };
  const voterGroups = visibleResults
    ? parsed.answers.map((answer) => ({
        answer,
        ids: results.answers.find((row) => row.id === answer.id)?.voters ?? [],
      }))
    : [];

  return (
    <>
      <section
        className={css.Card}
        aria-label={s.poll}
        data-poll-card
        data-poll-ended={results.isEnded}
      >
        <header className={css.Head}>
          <h3 className={css.Question} {...ownDirectionLine}>
            {revealDirectionControls(parsed.question)}
          </h3>
          <div className={css.Meta}>
            <span className={css.Badge}>{s.choices(parsed.maxSelections)}</span>
            {results.isEnded && <span className={css.Badge}>{s.ended}</span>}
            {edited && <span className={css.Badge}>{s.edited}</span>}
          </div>
        </header>
        <div
          className={css.Options}
          role={multi ? 'group' : 'radiogroup'}
          aria-label={s.pollAnswers}
        >
          {parsed.answers.map((answer, index) => {
            const isSelected = selected.has(answer.id);
            const tally = visibleResults
              ? results.answers.find((row) => row.id === answer.id)
              : undefined;
            const isWinner = results.isEnded && results.winnerIds.includes(answer.id);
            const atLimit = multi && selected.size >= parsed.maxSelections && !isSelected;
            const labelId = `${votersId}-answer-${index}`;
            return (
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
                tabIndex={multi || isSelected || (!selected.size && index === 0) ? undefined : -1}
                onKeyDown={(event) => arrowVote(event, index)}
                onClick={() => choose(answer.id)}
              >
                {visibleResults && tally && (
                  <span
                    aria-hidden="true"
                    className={css.Bar}
                    style={{ inlineSize: `${tally.percent}%` }}
                  />
                )}
                <span className={css.OptionText} id={labelId} {...ownDirectionLine}>
                  {revealDirectionControls(answer.text)}
                </span>
                {visibleResults && tally && (
                  <span className={css.Tally} id={`${labelId}-count`}>
                    {s.tally(tally.count, tally.percent, isWinner)}
                  </span>
                )}
                {visibleResults && tally && (
                  <span className={css.VoterAvatars} aria-hidden="true">
                    {tally.voters.slice(0, 3).map((userId) => {
                      const mxc = room?.getMember(userId)?.getMxcAvatarUrl();
                      return (
                        <UserAvatar
                          key={userId}
                          userId={userId}
                          className={css.Avatar}
                          alt=""
                          src={
                            mxc
                              ? (mxcUrlToHttp(mx, mxc, authenticateMedia, 36, 36, 'crop') ??
                                undefined)
                              : undefined
                          }
                          renderFallback={() => asText(userId, room).slice(0, 1).toUpperCase()}
                        />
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
          <p className={css.Status}>{s.hiddenResults}</p>
        )}
        {showIncomplete && (
          <div className={css.Warning} role="status">
            {s.incomplete}
            {loadFailed && (
              <button className={css.Button} type="button" onClick={retry}>
                {s.retry}
              </button>
            )}
          </div>
        )}
        {voteFailed && (
          <p className={css.Error} role="alert">
            {s.voteError}
          </p>
        )}

        {editFailed && (
          <p className={css.Error} role="alert">
            {s.editError}
          </p>
        )}
        <footer className={css.Actions}>
          {!readOnly && canVote && selected.size > 0 && (
            <button
              className={css.Button}
              type="button"
              disabled={votePending}
              onClick={() => void submitVote([])}
            >
              {s.removeVote}
            </button>
          )}
          {visibleResults && results.totalVoters > 0 && (
            <button
              className={css.Button}
              type="button"
              aria-expanded={votersOpen}
              aria-controls={votersId}
              onClick={() => setVotersOpen((value) => !value)}
            >
              {votersOpen ? s.hideVoters : s.viewVoters}
            </button>
          )}
          {!readOnly && canEdit && (
            <button
              className={css.Button}
              type="button"
              onClick={() => {
                setEditFailed(false);
                setEditing(true);
              }}
            >
              {s.editTitle}
            </button>
          )}
          {!readOnly && canClose && (
            <button
              className={css.Button}
              type="button"
              onClick={() => {
                setEndFailed(false);
                setConfirmEnd(true);
              }}
            >
              {s.closePoll}
            </button>
          )}
          {votePending && (
            <span className={css.Status} role="status">
              {s.sendingVote}
            </span>
          )}
          {endPending && (
            <span className={css.Status} role="status">
              {s.closing}
            </span>
          )}
        </footer>
        {votersOpen && visibleResults && (
          <div id={votersId} className={css.VoterList} role="region" aria-label={s.viewVoters}>
            {voterGroups.map(({ answer, ids }) => (
              <div className={css.VoterGroup} key={answer.id}>
                <strong {...ownDirectionLine}>{revealDirectionControls(answer.text)}:</strong>
                {ids.length === 0 ? (
                  <span>{s.noVoters}</span>
                ) : (
                  ids.map((id) => (
                    <span key={id} {...ownDirectionLine}>
                      {revealDirectionControls(asText(id, room))}
                    </span>
                  ))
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
          disabledReason={!canEdit ? s.cannotEdit : undefined}
          submitError={editFailed ? s.editError : undefined}
          onClose={() => setEditing(false)}
          onSubmit={saveEdit}
        />
      )}
      {confirmEnd && (
        <ActionDialog
          label={s.closePollTitle}
          onClose={() => setConfirmEnd(false)}
          busy={endPending}
          initialFocus="[data-poll-cancel]"
        >
          <p>{s.closePollDescription}</p>
          {endFailed && (
            <p className={css.Error} role="alert">
              {s.closeError}
            </p>
          )}
          <div className={css.Actions}>
            <button
              className={css.Button}
              type="button"
              data-poll-cancel=""
              onClick={() => setConfirmEnd(false)}
            >
              {s.cancel}
            </button>
            <button
              className={css.Button}
              type="button"
              disabled={endPending || !canClose}
              onClick={() => void closePoll()}
            >
              {s.confirmClose}
            </button>
          </div>
        </ActionDialog>
      )}
    </>
  );
}
