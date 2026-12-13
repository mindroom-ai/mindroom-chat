import { useTranslation } from 'react-i18next';
import { useId, useMemo, useState, type KeyboardEvent, type SubmitEvent } from 'react';
import { Icon, IconButton, Icons } from 'folds';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import {
  MAX_POLL_ANSWERS,
  MIN_POLL_ANSWERS,
  newPollAnswerId,
  validatePollDraft,
} from '../../event-store/polls/pollProtocol';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { ownDirectionLine } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import { FormSheet } from '../../ui/kit/FormSheet';
import { SheetActions } from '../../ui/kit/PropertyList';
import { TextField } from '../../ui/kit/TextField';
import * as segmented from '../../ui/styles/Segmented.css';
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
  const screenSize = useScreenSizeContext();
  const formId = useId();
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
    <FormSheet
      title={heading}
      onClose={onClose}
      busy={busy}
      closeLabel={t('sharedUi.textViewer.close')}
      footer={
        <SheetActions>
          <KitButton type="button" onClick={onClose} disabled={busy}>
            {t('featureUi.polls.cancel')}
          </KitButton>
          <KitButton type="submit" form={formId} tone="primary" disabled={busy || !!disabledReason}>
            {mode === 'create' ? t('featureUi.polls.createTitle') : t('featureUi.polls.editSubmit')}
          </KitButton>
        </SheetActions>
      }
    >
      <form
        id={formId}
        aria-label={heading}
        className={css.Form}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keep keyboard scrolling available when all controls are disabled.
        tabIndex={busy ? 0 : undefined}
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        <TextField
          label={t('featureUi.polls.question')}
          autoFocus={screenSize !== ScreenSize.Mobile}
          disabled={busy}
          {...ownDirectionLine}
          value={draft.question}
          onChange={(event) => update({ question: event.currentTarget.value })}
        />
        <fieldset className={css.Fieldset}>
          <legend className={css.Legend}>{t('featureUi.polls.answers')}</legend>
          <div className={css.Answers}>
            {draft.answers.map((answer, index) => (
              <div className={css.AnswerRow} key={answer.id}>
                <TextField
                  disabled={busy}
                  ariaLabel={t('featureUi.polls.answer', { number: index + 1 })}
                  placeholder={t('featureUi.polls.answer', { number: index + 1 })}
                  {...ownDirectionLine}
                  value={answer.text}
                  onChange={(event) => setAnswer(answer.id, event.currentTarget.value)}
                />
                <IconButton
                  size="300"
                  variant="SurfaceVariant"
                  fill="None"
                  type="button"
                  aria-label={t('featureUi.polls.moveUp', { number: index + 1 })}
                  disabled={index === 0 || busy}
                  onClick={() => moveAnswer(index, -1)}
                >
                  <Icon size="100" src={Icons.ArrowTop} aria-hidden />
                </IconButton>
                <IconButton
                  size="300"
                  variant="SurfaceVariant"
                  fill="None"
                  type="button"
                  aria-label={t('featureUi.polls.moveDown', { number: index + 1 })}
                  disabled={index === draft.answers.length - 1 || busy}
                  onClick={() => moveAnswer(index, 1)}
                >
                  <Icon size="100" src={Icons.ArrowBottom} aria-hidden />
                </IconButton>
                <IconButton
                  size="300"
                  variant="Critical"
                  fill="Soft"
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
                  <Icon size="100" src={Icons.Cross} aria-hidden />
                </IconButton>
              </div>
            ))}
          </div>
          <div>
            <KitButton
              size="sm"
              before={<Icon size="50" src={Icons.Plus} aria-hidden />}
              onClick={addAnswer}
              disabled={draft.answers.length >= MAX_POLL_ANSWERS || busy}
            >
              {t('featureUi.polls.addAnswer')}
            </KitButton>
          </div>
        </fieldset>
        <fieldset className={css.Fieldset}>
          <legend className={css.Legend}>{t('featureUi.polls.selection')}</legend>
          <div
            className={segmented.Segments}
            role="radiogroup"
            aria-label={t('featureUi.polls.selection')}
          >
            {[false, true].map((value) => (
              <KitButton
                key={String(value)}
                className={css.Segment}
                size="sm"
                fill="None"
                role="radio"
                aria-checked={multiple === value}
                tabIndex={multiple === value ? 0 : -1}
                onKeyDown={arrowToggle}
                disabled={busy}
                onClick={() => changeMultiple(value)}
              >
                {value ? t('featureUi.polls.multipleChoice') : t('featureUi.polls.singleChoice')}
              </KitButton>
            ))}
          </div>
          {multiple && (
            <TextField
              label={t('featureUi.polls.maxSelections')}
              disabled={busy}
              type="number"
              min={2}
              max={draft.answers.length}
              value={draft.maxSelections || ''}
              onChange={(event) => update({ maxSelections: Number(event.currentTarget.value) })}
            />
          )}
        </fieldset>
        <fieldset className={css.Fieldset}>
          <legend className={css.Legend}>{t('featureUi.polls.visibility')}</legend>
          <div
            className={segmented.Segments}
            role="radiogroup"
            aria-label={t('featureUi.polls.visibility')}
          >
            {(['disclosed', 'undisclosed'] as const).map((kind) => (
              <KitButton
                key={kind}
                className={css.Segment}
                size="sm"
                fill="None"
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
              </KitButton>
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
      </form>
    </FormSheet>
  );
}
