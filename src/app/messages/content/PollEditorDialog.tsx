import { useTranslation } from 'react-i18next';
import { useMemo, useState, type KeyboardEvent, type SubmitEvent } from 'react';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import {
  MAX_POLL_ANSWERS,
  MIN_POLL_ANSWERS,
  newPollAnswerId,
  validatePollDraft,
} from '../../event-store/polls/pollProtocol';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import * as segmented from '../../ui/styles/Segmented.css';
import { ownDirectionLine } from '../../ui/directional';
import { Modal500 } from '../../ui/Modal500';
import * as css from './PollEditorDialog.css';

type PollEditorDialogProps = {
  mode: 'create' | 'edit';
  initial?: PollDraft;
  disabledReason?: string;
  onSubmit(draft: PollDraft): Promise<void>;
  onClose(): void;
  initialQuestion?: string;
};

const newDraft = (question = ''): PollDraft => ({
  question,
  answers: [newPollAnswerId(), newPollAnswerId()].map((id) => ({ id, text: '' })),
  kind: 'disclosed',
  maxSelections: 1,
});

const arrowKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
const arrowToggle = (event: KeyboardEvent<HTMLButtonElement>) => {
  if (!arrowKeys.has(event.key)) return;
  const { currentTarget } = event;
  const other = currentTarget.previousElementSibling ?? currentTarget.nextElementSibling;
  if (!(other instanceof HTMLButtonElement) || other.disabled) return;
  event.preventDefault();
  other.focus();
  other.click();
};

export function PollEditorDialog({
  mode,
  initial,
  disabledReason,
  onSubmit,
  onClose,
  initialQuestion,
}: PollEditorDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<PollDraft>(() => initial ?? newDraft(initialQuestion));
  const [attempted, setAttempted] = useState(false);
  const [requestError, setRequestError] = useState<'createError' | 'editError'>();
  const [busy, setBusy] = useState(false);
  const [multiple, setMultiple] = useState(draft.maxSelections > 1);
  const validation = useMemo(() => {
    const issue =
      multiple && draft.maxSelections < 2 ? 'maxSelections' : validatePollDraft(draft, mode);
    return issue;
  }, [draft, mode, multiple]);
  const error = attempted ? validation : undefined;
  const update = (patch: Partial<PollDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const setAnswer = (id: string, text: string) =>
    update({ answers: draft.answers.map((a) => (a.id === id ? { ...a, text } : a)) });
  const addAnswer = () => {
    if (draft.answers.length >= MAX_POLL_ANSWERS) return;
    update({ answers: [...draft.answers, { id: newPollAnswerId(), text: '' }] });
  };
  const moveAnswer = (index: number, offset: -1 | 1) => {
    const target = index + offset;
    if (target < 0 || target >= draft.answers.length) return;
    const answers = [...draft.answers];
    const first = answers[index];
    const second = answers[target];
    if (!first || !second) return;
    [answers[index], answers[target]] = [second, first];
    update({ answers });
  };
  const changeMultiple = (value: boolean) => {
    if (value !== multiple) update({ maxSelections: value ? 2 : 1 });
    setMultiple(value);
  };
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAttempted(true);
    if (validation || disabledReason || busy) return;
    setRequestError(undefined);
    setBusy(true);
    try {
      await onSubmit({
        ...draft,
        question: draft.question.trim(),
        answers: draft.answers.map((a) => ({ ...a, text: a.text.trim() })),
      });
    } catch {
      setRequestError(mode === 'create' ? 'createError' : 'editError');
    } finally {
      setBusy(false);
    }
  };
  const heading =
    mode === 'create' ? t('featureUi.polls.createTitle') : t('featureUi.polls.editTitle');

  return (
    <Modal500 requestClose={onClose} narrow fitContent fillPhoneScreen closeDisabled={busy}>
      <form
        className={css.Form}
        noValidate
        onSubmit={(event) => void submit(event)}
        aria-label={heading}
      >
        <header className={css.TitleBar}>
          <h2 data-dialog-title className={css.Title}>
            {heading}
          </h2>
          <DialogCloseButton
            label={t('featureUi.polls.editorClose')}
            onClick={onClose}
            disabled={busy}
          />
        </header>
        <SheetScrollArea tabIndex={0}>
          <div className={css.Scroll}>
            <label className={css.Field}>
              <span className={css.Label}>{t('featureUi.polls.question')}</span>
              <input
                autoFocus
                className={css.Input}
                disabled={busy}
                aria-label={t('featureUi.polls.question')}
                {...ownDirectionLine}
                value={draft.question}
                onChange={(event) => update({ question: event.currentTarget.value })}
              />
            </label>
            <fieldset className={css.Fieldset}>
              <legend className={css.Label}>{t('featureUi.polls.answers')}</legend>
              <div className={css.Answers}>
                {draft.answers.map((answer, index) => (
                  <div className={css.AnswerRow} key={answer.id}>
                    <input
                      className={css.Input}
                      disabled={busy}
                      aria-label={t('featureUi.polls.answer', { number: index + 1 })}
                      {...ownDirectionLine}
                      value={answer.text}
                      onChange={(event) => setAnswer(answer.id, event.currentTarget.value)}
                    />
                    <button
                      className={css.Button}
                      type="button"
                      aria-label={t('featureUi.polls.moveUp', { number: index + 1 })}
                      disabled={index === 0 || busy}
                      onClick={() => moveAnswer(index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      className={css.Button}
                      type="button"
                      aria-label={t('featureUi.polls.moveDown', { number: index + 1 })}
                      disabled={index === draft.answers.length - 1 || busy}
                      onClick={() => moveAnswer(index, 1)}
                    >
                      ↓
                    </button>
                    <button
                      className={`${css.Button} ${css.Remove}`}
                      type="button"
                      aria-label={t('featureUi.polls.removeAnswer', { number: index + 1 })}
                      disabled={draft.answers.length <= MIN_POLL_ANSWERS || busy}
                      onClick={() => {
                        const answers = draft.answers.filter((a) => a.id !== answer.id);
                        update({
                          answers,
                          maxSelections: Math.min(draft.maxSelections, answers.length),
                        });
                      }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              <button
                className={css.Button}
                type="button"
                onClick={addAnswer}
                disabled={draft.answers.length >= MAX_POLL_ANSWERS || busy}
              >
                {t('featureUi.polls.addAnswer')}
              </button>
            </fieldset>
            <fieldset className={css.Fieldset}>
              <legend className={css.Label}>{t('featureUi.polls.selection')}</legend>
              <div
                className={segmented.Segments}
                role="radiogroup"
                aria-label={t('featureUi.polls.selection')}
              >
                {[false, true].map((value) => (
                  <button
                    key={String(value)}
                    className={segmented.Segment}
                    type="button"
                    role="radio"
                    aria-checked={multiple === value}
                    tabIndex={multiple === value ? 0 : -1}
                    onKeyDown={arrowToggle}
                    disabled={busy}
                    onClick={() => changeMultiple(value)}
                  >
                    {value
                      ? t('featureUi.polls.multipleChoice')
                      : t('featureUi.polls.singleChoice')}
                  </button>
                ))}
              </div>
              {multiple && (
                <label className={css.Field}>
                  <span className={css.Label}>{t('featureUi.polls.maxSelections')}</span>
                  <input
                    className={css.Input}
                    disabled={busy}
                    type="number"
                    min={2}
                    max={draft.answers.length}
                    value={draft.maxSelections || ''}
                    onChange={(event) =>
                      update({ maxSelections: Number(event.currentTarget.value) })
                    }
                  />
                </label>
              )}
            </fieldset>
            <fieldset className={css.Fieldset}>
              <legend className={css.Label}>{t('featureUi.polls.visibility')}</legend>
              <div
                className={segmented.Segments}
                role="radiogroup"
                aria-label={t('featureUi.polls.visibility')}
              >
                {(['disclosed', 'undisclosed'] as const).map((kind) => (
                  <button
                    key={kind}
                    className={segmented.Segment}
                    type="button"
                    role="radio"
                    disabled={busy}
                    aria-checked={draft.kind === kind}
                    tabIndex={draft.kind === kind ? 0 : -1}
                    onKeyDown={arrowToggle}
                    onClick={() => update({ kind })}
                  >
                    {kind === 'disclosed'
                      ? t('featureUi.polls.disclosed')
                      : t('featureUi.polls.undisclosed')}
                  </button>
                ))}
              </div>
              <p className={css.Note}>{t(`featureUi.polls.visibilityNote.${draft.kind}`)}</p>
            </fieldset>
            {(error || disabledReason || requestError) && (
              <p className={css.Error} role="alert">
                {error
                  ? t(`featureUi.polls.validation.${error}`)
                  : (disabledReason ?? (requestError && t(`featureUi.polls.${requestError}`)))}
              </p>
            )}
          </div>
        </SheetScrollArea>
        <footer className={css.Footer}>
          <button className={css.Button} type="button" onClick={onClose} disabled={busy}>
            {t('featureUi.polls.cancel')}
          </button>
          <button className={css.Button} type="submit" disabled={busy || !!disabledReason}>
            {mode === 'create' ? t('featureUi.polls.createTitle') : t('featureUi.polls.editSubmit')}
          </button>
        </footer>
      </form>
    </Modal500>
  );
}
