import { KeyboardEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { matchesHotkey } from '../../shortcuts/shortcuts';
import { type MatrixEvent, RelationType, type Room } from 'matrix-js-sdk';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { Box, Spinner, Text, color, config } from 'folds';
import { getPrevWorldRange } from '../../editor/utils';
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
import { EditorButtons } from './EditorButtons';
import { getEditorDocument, getEditedContent, isUnchanged } from './editorContent';
import { isEditableMediaContent } from './canEditMessageEvent';
import { MediaMessageEditor } from './MediaMessageEditor';
import { buildEditContent } from './longEdit';
import { useEditableContent } from './useEditableContent';
import { TEXT_MSGTYPES } from '../../event-store/timeline/timelineRowTypes';
import { keepThreadForkRef } from '../../event-store/threads/threadFork';

/** The message being edited, and what to do once the edit is saved or dropped. */
export type EditSession = { room: Room; mEvent: MatrixEvent; onDone: () => void };

/** The editor once the text it starts from is known. */
function LoadedMessageEditor({
  room,
  mEvent,
  content,
  onDone,
}: EditSession & { content: Record<string, unknown> }) {
  const editor = useEditor();
  const isMarkdown = useSettingValue(settingsAtom, 'isMarkdown');
  const enterForNewline = useSettingValue(settingsAtom, 'enterForNewline');
  const linkSchemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  // Read once: later setting changes must not reset what is being typed.
  const [startDocument] = useState(() => getEditorDocument(content, isMarkdown, linkSchemes));
  const [status, setStatus] = useState<'editing' | 'saving' | 'failed'>('editing');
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
    // Imported HTML can round-trip differently even when the document has not changed.
    if (JSON.stringify(editor.children) === JSON.stringify(startDocument)) {
      onDone();
      return;
    }
    const msgtype =
      typeof content.msgtype === 'string' && TEXT_MSGTYPES.has(content.msgtype)
        ? content.msgtype
        : 'm.text';
    const edited = getEditedContent(
      editor,
      isMarkdown,
      msgtype,
      client.getUserId() ?? undefined,
      linkSchemes
    );
    if (!edited) return;
    if (isUnchanged(content, edited)) {
      onDone();
      return;
    }
    setStatus('saving');
    try {
      // A fork's root stays a fork: MindRoom reads the reference from the edited message.
      const newContent = keepThreadForkRef(mEvent.getOriginalContent(), edited);
      const edit = await buildEditContent(client, room, newContent, {
        rel_type: RelationType.Replace,
        event_id: eventId,
      });
      await client.sendMessage(room.roomId, mEvent.threadRootId ?? null, edit as never);
      onDone();
    } catch {
      setStatus('failed');
    }
  }, [
    client,
    content,
    editor,
    isMarkdown,
    linkSchemes,
    mEvent,
    onDone,
    room,
    saving,
    startDocument,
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
      {status === 'failed' && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {t('threadActions.failed')}
        </Text>
      )}
      <EditorButtons busy={saving} onSave={() => void save()} onCancel={onDone} />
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
  if (editable.content) {
    return isEditableMediaContent(editable.content) ? (
      <MediaMessageEditor room={room} mEvent={mEvent} content={editable.content} onDone={onDone} />
    ) : (
      <LoadedMessageEditor room={room} mEvent={mEvent} content={editable.content} onDone={onDone} />
    );
  }
  return (
    <Box direction="Column" gap="200" style={{ paddingBlock: config.space.S100 }}>
      {editable.failed ? (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {t('threadActions.failed')}
        </Text>
      ) : (
        <Spinner size="200" variant="Secondary" />
      )}
      <EditorButtons busy={false} onCancel={onDone} />
    </Box>
  );
}
