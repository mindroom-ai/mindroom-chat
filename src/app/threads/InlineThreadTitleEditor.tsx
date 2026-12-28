import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { describeError } from '../lib/describeError';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import { ownDirectionLine } from '../ui/directional';
import { TextField } from '../ui/kit/TextField';
import { isComposingKey } from '../shortcuts/shortcuts';
import {
  getThreadSummaryActionError,
  normalizeSummaryText,
  saveThreadSummary,
  SUMMARY_MAX_LENGTH,
} from './summary/threadSummaryActions';
import * as css from './ThreadContextBanner.css';

/** What the title needs to start editing; both undefined where the user may not set it. */
export type ThreadTitleEditStart = {
  onDoubleClick?: () => void;
  /** Says how to rename, for the title's tooltip. */
  hint?: string;
};

type TitleEdit = {
  roomId: string;
  rootId: string;
  initialTitle: string;
  draft: string;
  saving: boolean;
  /** Set once a too long title was sent, so its length shows. */
  tooLong: boolean;
  failure?: { error: unknown };
};

/** The banner owns the edit so its navigation controls can respect the same draft. */
export function useInlineThreadTitleEdit(roomId: string, rootId: string, visible: boolean) {
  const [edit, setEdit] = useState<TitleEdit>();
  // Read by the handlers, which can run before the render that follows the last change.
  const editRef = useRef(edit);
  const update = (next: TitleEdit | undefined) => {
    editRef.current = next;
    setEdit(next);
  };
  const shown = visible && edit?.roomId === roomId && edit.rootId === rootId ? edit : undefined;
  useReportUnsavedAnswer(!!shown);
  // Hiding the editor or opening another thread ends the edit.
  if (edit && !shown) update(undefined);
  return { shown, editRef, update };
}

type InlineThreadTitleEditorProps = {
  room: Room;
  rootId: string;
  /** The title shown: the summary, else the whole start of the first message. */
  text: string;
  edit: ReturnType<typeof useInlineThreadTitleEdit>;
  children: (start: ThreadTitleEditStart) => ReactNode;
};

const titleLength = (draft: string) => Array.from(normalizeSummaryText(draft)).length;

/**
 * The thread banner's title, which a double-click turns into a field that sets it as the thread's
 * summary: Enter or leaving the field saves, Escape keeps the title as it was.
 */
export function InlineThreadTitleEditor({
  room,
  rootId,
  text,
  edit: { shown, editRef, update },
  children,
}: InlineThreadTitleEditorProps) {
  const { t } = useTranslation();
  const mx = useOptionalMatrixClient();
  const inputRef = useRef<HTMLInputElement>(null);

  const editing = !!shown;
  useEffect(() => {
    // Focusing inside the sticky banner would otherwise scroll the thread to its first message.
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [editing]);
  const failure = shown?.failure;
  useEffect(() => {
    // A failed save takes the focus back only from nowhere (the field was disabled while it
    // saved), not from where a click that left the field put it.
    const input = inputRef.current;
    if (!failure || !input) return;
    const { activeElement, body } = input.ownerDocument;
    if (!activeElement || activeElement === body) input.focus({ preventScroll: true });
  }, [failure]);

  const editable =
    !!mx &&
    isConfirmedMatrixEventId(rootId) &&
    getThreadSummaryActionError(mx, room, rootId) === undefined;

  if (!shown || !mx) {
    if (!editable) return <>{children({})}</>;
    return (
      <>
        {children({
          hint: t('thread.renameHint'),
          onDoubleClick: () =>
            update({
              roomId: room.roomId,
              rootId,
              initialTitle: normalizeSummaryText(text),
              draft: text,
              saving: false,
              tooLong: false,
            }),
        })}
      </>
    );
  }

  const save = () => {
    const current = editRef.current;
    if (!current || current.saving) return;
    const title = normalizeSummaryText(current.draft);
    if (!title || title === current.initialTitle || title === normalizeSummaryText(text)) {
      update(undefined);
      return;
    }
    if (Array.from(title).length > SUMMARY_MAX_LENGTH) {
      update({ ...current, tooLong: true });
      return;
    }
    const saving: TitleEdit = { ...current, saving: true, failure: undefined };
    update(saving);
    saveThreadSummary(mx, room, rootId, title).then(
      () => {
        if (editRef.current === saving) update(undefined);
      },
      (error: unknown) => {
        if (editRef.current === saving) update({ ...saving, saving: false, failure: { error } });
      }
    );
  };

  const length = titleLength(shown.draft);
  const tooLong = shown.tooLong && length > SUMMARY_MAX_LENGTH;
  return (
    <>
      <div
        className={css.TitleEditor}
        // A right-click anywhere in the editor belongs to the field, not the banner's menu.
        onContextMenu={(event) => event.stopPropagation()}
      >
        <TextField
          ref={inputRef}
          className={css.TitleInput}
          ariaLabel={t('threadActions.summary')}
          aria-invalid={tooLong ? true : undefined}
          data-invalid={tooLong ? '' : undefined}
          value={shown.draft}
          disabled={shown.saving}
          onChange={(event) => update({ ...shown, draft: event.target.value })}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.stopPropagation();
              return;
            }
            // An input method's Enter and Escape confirm or drop its candidate, not the title.
            const composing = isComposingKey(event.nativeEvent);
            if (event.key === 'Enter' && !composing) {
              event.preventDefault();
              save();
            } else if (event.key === 'Escape') {
              // The thread's own Escape (back to the composer, read) waits for the field to close.
              event.stopPropagation();
              if (composing) return;
              event.preventDefault();
              update(undefined);
            }
          }}
          {...ownDirectionLine}
        />
      </div>
      {tooLong && (
        <Text as="span" role="alert" size="T200">
          {t('threadActions.length', { count: length, max: SUMMARY_MAX_LENGTH })}
        </Text>
      )}
      {failure && (
        <Text as="span" role="alert" size="T200">
          {describeError(t, failure.error)}
        </Text>
      )}
    </>
  );
}
