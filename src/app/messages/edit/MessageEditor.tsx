import { KeyboardEvent, useCallback, useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { matchesHotkey } from '../../shortcuts/shortcuts';
import { type IContent, type MatrixEvent, RelationType, type Room } from 'matrix-js-sdk';
import { type Descendant, Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { Box, Button, Spinner, Text, color, config } from 'folds';
import { createParagraphElement, getPrevWorldRange } from '../../editor/utils';
import { prepareEditorMessage, resolveTextMessage } from '../../editor/messageOutput';
import { htmlHasEditorAtoms, htmlToEditorInput } from '../../editor/input';
import {
  getMarkdownEngine,
  loadMarkdownEngine,
  MarkdownLoadError,
  requireMarkdownEngine,
} from '../../rich-text/markdown/loadMarkdownEngine';
import { ReloadWouldLoseWorkContext } from '../../ui/PartUnavailable';
import { CustomEditor, useEditor } from '../../editor/Editor';
import {
  AutocompletePrefix,
  type AutocompleteQuery,
  getAutocompleteQuery,
} from '../../editor/autocomplete/autocompleteQuery';
import { EmoticonAutocomplete } from '../../editor/autocomplete/EmoticonAutocomplete';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { useImagePackRooms } from '../../emoji/useImagePackRooms';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useSettingValue } from '../../preferences/useSettingValue';
import { settingsAtom } from '../../preferences/settings';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { mobileOrTablet } from '../../lib/user-agent';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { reloadForNewVersion } from '../../config/appUpdate';
import { trimReplyFromBody } from '../../matrix/room';
import { buildEditContent } from './longEdit';
import { useEditableContent } from './useEditableContent';
import { TEXT_MSGTYPES } from '../../event-store/timeline/timelineRowTypes';
import { keepThreadForkRef } from '../../event-store/threads/threadFork';

const CUSTOM_HTML = 'org.matrix.custom.html';

/**
 * The lines the editor starts with: the message's HTML, as Markdown source when Markdown is on,
 * or one line per line of its body when it has no HTML. A reply fallback is not part of the text.
 */
export const getEditorDocument = (
  content: Record<string, unknown>,
  markdown: boolean,
  linkSchemes?: readonly string[]
): Descendant[] => {
  const html = content.format === CUSTOM_HTML ? content.formatted_body : undefined;
  const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : '';
  if (typeof html === 'string' && html.trim() !== '') {
    const matchesSource =
      markdown &&
      body &&
      !htmlHasEditorAtoms(html) &&
      getMarkdownEngine()?.renderComposerMarkdown(body, linkSchemes).trimEnd() === html.trimEnd();
    if (!matchesSource) return htmlToEditorInput(html, markdown);
  }
  return body.split('\n').map((line) => createParagraphElement(line));
};

/**
 * The `m.new_content` of an edit: the plain body, HTML only when it says more than the body,
 * and the people the text mentions (MSC3952). Undefined when no text is left.
 */
export const getEditedContent = async (
  editor: Editor,
  markdown: boolean,
  msgtype: string,
  ownUserId?: string,
  linkSchemes?: readonly string[]
): Promise<IContent | undefined> => {
  const draft = prepareEditorMessage(editor, editor.children, msgtype, ownUserId, {
    markdown,
    linkSchemes,
  });
  return draft && resolveTextMessage(draft);
};

/** True when saving would send the text the message already has. */
export const isUnchanged = (before: Record<string, unknown>, after: IContent): boolean =>
  before.body === after.body &&
  (before.format === CUSTOM_HTML && typeof before.formatted_body === 'string'
    ? before.formatted_body.trimEnd()
    : undefined) ===
    (typeof after.formatted_body === 'string' ? after.formatted_body.trimEnd() : undefined);

/** The message being edited, and what to do once the edit is saved or dropped. */
type EditSession = { room: Room; mEvent: MatrixEvent; onDone: () => void };

const reloadPage = () => void reloadForNewVersion().catch(() => undefined);

function EditorButtons({
  busy,
  action,
  onCancel,
}: {
  busy: boolean;
  action?: { label: string; onClick: () => void };
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Box gap="200" alignItems="Center">
      {action && (
        <Button
          type="button"
          size="300"
          radii="300"
          variant="Primary"
          disabled={busy}
          before={busy ? <Spinner size="50" variant="Primary" fill="Solid" /> : undefined}
          onClick={action.onClick}
        >
          <Text size="B300">{action.label}</Text>
        </Button>
      )}
      <Button
        type="button"
        size="300"
        radii="300"
        variant="Secondary"
        fill="Soft"
        disabled={busy}
        onClick={onCancel}
      >
        <Text size="B300">{t('featureUi.room.message.messageEditor.cancel')}</Text>
      </Button>
    </Box>
  );
}

/** The editor once the text it starts from is known. */
function LoadedMessageEditor({
  room,
  mEvent,
  content,
  startMarkdown,
  onDone,
}: EditSession & { content: Record<string, unknown>; startMarkdown: boolean }) {
  const editor = useEditor();
  const isMarkdown = useSettingValue(settingsAtom, 'isMarkdown');
  const enterForNewline = useSettingValue(settingsAtom, 'enterForNewline');
  // Read once: later setting changes must not reset what is being typed.
  const linkSchemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  const [startDocument] = useState(() => getEditorDocument(content, startMarkdown, linkSchemes));
  const [initialSnapshot] = useState(() => JSON.stringify(startDocument));
  const [status, setStatus] = useState<'editing' | 'saving' | 'failed' | MarkdownLoadError>(
    'editing'
  );
  const saving = status === 'saving';
  const client = useMatrixClient();
  const composing = useComposingCheck();
  const { t } = useTranslation();
  // `:shortcode` suggestions, as in the composer: the room's, its spaces' and the server's packs.
  const packRooms = useImagePackRooms(room.roomId, useAtomValue(roomToParentsAtom));
  const [emoticonQuery, setEmoticonQuery] = useState<AutocompleteQuery<string>>();
  const [emoticonsShown, setEmoticonsShown] = useState(false);
  const closeEmoticons = useCallback(() => setEmoticonQuery(undefined), []);
  const syncEmoticonQuery = useCallback(() => {
    const range = getPrevWorldRange(editor);
    setEmoticonQuery(
      range ? getAutocompleteQuery(editor, range, [AutocompletePrefix.Emoticon]) : undefined
    );
  }, [editor]);
  const emoticonMenuOpen = emoticonQuery !== undefined && emoticonsShown;

  // Typing moves here when the editor opens, with the caret after the text.
  useEffect(() => {
    Transforms.select(editor, Editor.end(editor, []));
    ReactEditor.focus(editor);
  }, [editor]);

  const save = useCallback(async () => {
    const eventId = mEvent.getId();
    if (!eventId || saving) return;
    // The imported document need not reproduce the original wire bytes. Merely moving the
    // cursor, or undoing all changes, must not send a replacement.
    if (JSON.stringify(editor.children) === initialSnapshot) {
      onDone();
      return;
    }
    const msgtype =
      typeof content.msgtype === 'string' && TEXT_MSGTYPES.has(content.msgtype)
        ? content.msgtype
        : 'm.text';
    setStatus('saving');
    try {
      const edited = await getEditedContent(
        editor,
        isMarkdown,
        msgtype,
        client.getUserId() ?? undefined,
        linkSchemes
      );
      if (!edited) {
        setStatus('editing');
        return;
      }
      if (isUnchanged(content, edited)) {
        onDone();
        return;
      }
      // A fork's root stays a fork: MindRoom reads the reference from the edited message.
      const newContent = keepThreadForkRef(mEvent.getOriginalContent(), edited);
      const edit = await buildEditContent(client, room, newContent, {
        rel_type: RelationType.Replace,
        event_id: eventId,
      });
      await client.sendMessage(room.roomId, mEvent.threadRootId ?? null, edit as never);
      onDone();
    } catch (error) {
      setStatus(error instanceof MarkdownLoadError ? error : 'failed');
    }
  }, [
    client,
    content,
    editor,
    initialSnapshot,
    isMarkdown,
    linkSchemes,
    mEvent,
    onDone,
    room,
    saving,
  ]);

  const handleKeyDown = useCallback(
    (evt: KeyboardEvent<HTMLDivElement>) => {
      // slate-react 0.138.3+ forwards onKeyDown even in readOnly mode; ignore keys while saving.
      if (saving || composing(evt.nativeEvent)) return;
      if (matchesHotkey('escape', evt.nativeEvent)) {
        // Escape leaves the edit only; the thread or dialog around it stays open.
        evt.preventDefault();
        evt.stopPropagation();
        onDone();
        return;
      }
      // With suggestions open, Enter picks one (the menu listens for it) instead of saving.
      if (emoticonMenuOpen && matchesHotkey('enter', evt.nativeEvent)) {
        evt.preventDefault();
        return;
      }
      const saveKey = enterForNewline || mobileOrTablet() ? 'mod+enter' : 'enter';
      if (matchesHotkey(saveKey, evt.nativeEvent)) {
        evt.preventDefault();
        void save();
      }
    },
    [composing, emoticonMenuOpen, enterForNewline, onDone, save, saving]
  );

  const needsReload = status instanceof MarkdownLoadError && status.outcome === 'reloadNeeded';
  return (
    <Box direction="Column" gap="200" style={{ paddingBlock: config.space.S100 }}>
      {emoticonQuery && (
        <EmoticonAutocomplete
          editor={editor}
          query={emoticonQuery}
          packRooms={packRooms}
          onSuggestionsChange={setEmoticonsShown}
          requestClose={closeEmoticons}
        />
      )}
      <CustomEditor
        editor={editor}
        initialValue={startDocument}
        editableName="MessageEditor"
        styleMarkdown={isMarkdown}
        linkSchemes={linkSchemes}
        ariaLabel={t('mindroomUi.messages.mindroomMessage.editMessage')}
        placeholder={t('featureUi.room.message.messageEditor.editMessage')}
        readOnly={saving}
        maxHeight="40vh"
        onKeyDown={handleKeyDown}
        onKeyUp={syncEmoticonQuery}
      />
      {(status === 'failed' || status instanceof MarkdownLoadError) && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {t(status instanceof MarkdownLoadError ? status.messageKey : 'threadActions.failed')}
        </Text>
      )}
      <EditorButtons
        busy={saving}
        action={
          needsReload
            ? { label: t('sharedUi.partUnavailable.reload'), onClick: reloadPage }
            : { label: t('featureUi.room.message.messageEditor.save'), onClick: () => void save() }
        }
        onCancel={onDone}
      />
    </Box>
  );
}

/**
 * Edits a text message in place, in the composer's rich text editor, and sends the edit as an
 * `m.replace` event. It starts from the latest text, whole for a message sent as a long text,
 * and an edit too large for one event is sent as a long text too.
 */
export function MessageEditor({ room, mEvent, onDone }: EditSession) {
  const { t } = useTranslation();
  const editable = useEditableContent(room, mEvent);
  const markdown = useSettingValue(settingsAtom, 'isMarkdown');
  const [startMarkdown] = useState(markdown);
  const wouldLoseWork = useContext(ReloadWouldLoseWorkContext);
  const [status, setStatus] = useState<'ready' | 'loading' | 'retrying' | MarkdownLoadError>(() =>
    !startMarkdown || getMarkdownEngine() ? 'ready' : 'loading'
  );
  useEffect(() => {
    if (status !== 'loading' && status !== 'retrying') return undefined;
    let cancelled = false;
    const loading =
      status === 'loading' ? loadMarkdownEngine() : requireMarkdownEngine(wouldLoseWork);
    void loading.then(
      () => {
        if (!cancelled) setStatus('ready');
      },
      (error: unknown) => {
        if (!cancelled)
          setStatus(
            error instanceof MarkdownLoadError ? error : new MarkdownLoadError('failed', error)
          );
      }
    );
    return () => {
      cancelled = true;
    };
  }, [status, wouldLoseWork]);
  if (editable.content && status === 'ready') {
    return (
      <LoadedMessageEditor
        room={room}
        mEvent={mEvent}
        content={editable.content}
        startMarkdown={startMarkdown}
        onDone={onDone}
      />
    );
  }
  const problem = status instanceof MarkdownLoadError ? status : undefined;
  return (
    <Box direction="Column" gap="200" style={{ paddingBlock: config.space.S100 }}>
      {editable.failed || problem ? (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {t(problem?.messageKey ?? 'threadActions.failed')}
        </Text>
      ) : (
        <Spinner size="200" variant="Secondary" />
      )}
      <EditorButtons
        busy={false}
        action={
          problem &&
          (problem.outcome === 'reloadNeeded'
            ? { label: t('sharedUi.partUnavailable.reload'), onClick: reloadPage }
            : { label: t('sharedUi.partUnavailable.retry'), onClick: () => setStatus('retrying') })
        }
        onCancel={onDone}
      />
    </Box>
  );
}
