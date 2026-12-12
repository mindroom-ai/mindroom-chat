import { useAtomValue } from 'jotai';
import { Box, Button, Text, color, config } from 'folds';
import { MsgType } from 'matrix-js-sdk';
import { useCallback, useContext, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { CustomEditor, useEditor } from '../../editor/Editor';
import { EmoticonAutocomplete } from '../../editor/autocomplete/EmoticonAutocomplete';
import {
  AutocompletePrefix,
  getAutocompleteQuery,
  type AutocompleteQuery,
} from '../../editor/autocomplete/autocompleteQuery';
import { getPrevWorldRange } from '../../editor/utils';
import { useImagePackRooms } from '../../emoji/useImagePackRooms';
import { bytesToSize } from '../../lib/common';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { isRecord } from '../../lib/isRecord';
import { mobileOrTablet } from '../../lib/user-agent';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { discardFailedLocalEcho } from '../../matrix/protocol/pendingLocalEcho';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { settingsAtom } from '../../preferences/settings';
import { useSettingValue } from '../../preferences/useSettingValue';
import { matchesHotkey } from '../../shortcuts/shortcuts';
import { revealDirectionControls } from '../../ui/directional';
import { getMediaCaption } from '../content/bodyUrls';
import { EditorButtons } from './EditorButtons';
import type { EditSession } from './MessageEditor';
import { isEditableMediaContent, type EditableMediaContent } from './canEditMessageEvent';
import { getEditedContent, getEditorDocument, isUnchanged } from './editorContent';
import {
  MediaEditError,
  applyCaptionToMediaContent,
  buildCaptionOnlyMediaContent,
  buildMediaEditEnvelope,
  getMediaFilename,
  uploadReplacementMedia,
  type MediaCaption,
} from './mediaEdit';
import { MediaEditScope } from './mediaEditScope';
import { mediaEditStrings as strings } from './strings';
import { resolveEditableRevisionState } from './useEditableContent';

const isImageFile = (file: File) => file.type.startsWith('image/');

function ReplacementPreview({ file, spoiler }: { file: File; spoiler: boolean }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return src ? (
    <span style={{ display: 'block', overflow: 'hidden', lineHeight: 0 }}>
      <img
        src={src}
        alt=""
        width={40}
        height={40}
        style={{ objectFit: 'contain', filter: spoiler ? 'blur(12px)' : undefined }}
      />
    </span>
  ) : null;
}

const readMentions = (mentions: unknown): MediaCaption['mentions'] =>
  isRecord(mentions)
    ? {
        ...(Array.isArray(mentions.user_ids)
          ? { user_ids: mentions.user_ids.filter((id): id is string => typeof id === 'string') }
          : {}),
        ...(mentions.room === true ? { room: true } : {}),
      }
    : undefined;

const originalCaption = (content: EditableMediaContent): MediaCaption => {
  const plain = getMediaCaption(content) ?? '';
  const html =
    content.format === 'org.matrix.custom.html' && typeof content.formatted_body === 'string'
      ? content.formatted_body
      : undefined;
  return {
    plain,
    html,
    preserveHtml: true,
    mentions: readMentions(content['m.mentions']),
  };
};

export function MediaMessageEditor({
  room,
  mEvent,
  content,
  onDone,
}: EditSession & { content: EditableMediaContent }) {
  const client = useMatrixClient();
  const editor = useEditor();
  const isMarkdown = useSettingValue(settingsAtom, 'isMarkdown');
  const enterForNewline = useSettingValue(settingsAtom, 'enterForNewline');
  const linkSchemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  const composing = useComposingCheck();
  const [startDocument] = useState(() => {
    const caption = getMediaCaption(content);
    return getEditorDocument(caption ? { ...content, body: caption } : {}, isMarkdown, linkSchemes);
  });
  const [startSnapshot] = useState(() => JSON.stringify(startDocument));
  const [stagedFile, setStagedFile] = useState<File>();
  const fileInput = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<'editing' | 'uploading' | 'saving' | 'failed'>('editing');
  const [error, setError] = useState<string>();
  const busy = status === 'uploading' || status === 'saving';
  const submitInFlight = useRef(false);
  const mounted = useRef(false);
  const editScope = useContext(MediaEditScope);
  const releaseRow = useRef<(() => void) | undefined>(undefined);

  const packRooms = useImagePackRooms(room.roomId, useAtomValue(roomToParentsAtom));
  const [emoticonQuery, setEmoticonQuery] = useState<AutocompleteQuery<string>>();
  const [emoticonsShown, setEmoticonsShown] = useState(false);
  const closeEmoticons = useCallback(() => setEmoticonQuery(undefined), []);
  const syncEmoticonQuery = useCallback(() => {
    if (submitInFlight.current) return;
    const range = getPrevWorldRange(editor);
    setEmoticonQuery(
      range ? getAutocompleteQuery(editor, range, [AutocompletePrefix.Emoticon]) : undefined
    );
  }, [editor]);

  useEffect(() => {
    mounted.current = true;
    Transforms.select(editor, Editor.end(editor, []));
    ReactEditor.focus(editor);
    return () => {
      mounted.current = false;
      releaseRow.current?.();
      releaseRow.current = undefined;
    };
  }, [editor]);

  const save = async () => {
    if (submitInFlight.current || !mounted.current) return;
    const eventId = mEvent.getId();
    const saveHandle = eventId ? editScope?.beginSave(eventId) : undefined;
    const editorIsActive = () => mounted.current && !saveHandle?.signal.aborted;
    submitInFlight.current = true;
    try {
      if (!editorIsActive()) return;
      const sameDocument = JSON.stringify(editor.children) === startSnapshot;
      const original = originalCaption(content);
      const edited = sameDocument
        ? undefined
        : getEditedContent(
            editor,
            isMarkdown,
            MsgType.Text,
            client.getUserId() ?? undefined,
            linkSchemes
          );
      const untouched =
        sameDocument ||
        (original.plain
          ? !!edited &&
            isUnchanged(
              {
                ...content,
                body: original.plain,
                ...(original.html
                  ? { format: 'org.matrix.custom.html', formatted_body: original.html }
                  : { format: undefined, formatted_body: undefined }),
              },
              edited
            )
          : !edited || !(typeof edited.body === 'string' && edited.body.trim()));
      if (!stagedFile && untouched) {
        onDone();
        return;
      }
      const caption: MediaCaption = untouched
        ? original
        : {
            plain: typeof edited?.body === 'string' ? edited.body : '',
            html: typeof edited?.formatted_body === 'string' ? edited.formatted_body : undefined,
            mentions: readMentions(edited?.['m.mentions']),
          };
      const originalContent = mEvent.getOriginalContent();
      const startRevision = resolveEditableRevisionState(room, mEvent);
      if (!startRevision || !isEditableMediaContent(startRevision.content)) {
        throw new MediaEditError(strings.targetUnavailable);
      }
      const revision = startRevision.content;

      const retainEditorRow = () => {
        // Keep a rejected edit's draft so the user can scroll back to retry.
        if (eventId) releaseRow.current ??= editScope?.retainRow(eventId);
      };
      let newContent;
      if (stagedFile) {
        retainEditorRow();
        setStatus('uploading');
        const uploaded = await uploadReplacementMedia(client, room, stagedFile, {
          preserveSpoiler: revision[MEDIA_SPOILER_PROPERTY] === true,
        });
        if (saveHandle ? saveHandle.signal.aborted : !mounted.current) return;
        const latestRevision = resolveEditableRevisionState(room, mEvent);
        if (!latestRevision || latestRevision.revisionId !== startRevision.revisionId) {
          if (!editorIsActive()) return;
          throw new MediaEditError(strings.targetUnavailable);
        }
        if (room.hasEncryptionStateEvent() && !uploaded.file)
          throw new MediaEditError(strings.encryptionFailed);
        newContent = applyCaptionToMediaContent(
          uploaded,
          stagedFile.name,
          caption,
          originalContent
        );
      } else {
        newContent = buildCaptionOnlyMediaContent(revision, originalContent, caption);
        // A caption equal to the filename is the same as no caption.
        if (!original.plain && !getMediaCaption(newContent)) {
          onDone();
          return;
        }
        retainEditorRow();
      }
      if (editorIsActive()) {
        setStatus('saving');
        closeEmoticons();
      }
      const envelope = buildMediaEditEnvelope(mEvent, newContent);
      const txnId = client.makeTxnId();
      try {
        await client.sendMessage(
          room.roomId,
          mEvent.threadRootId ?? null,
          envelope as never,
          txnId
        );
      } catch (cause) {
        // The editor owns retries; a failed edit must not stay applied to the message.
        discardFailedLocalEcho(client, room.getEventForTxnId(txnId));
        throw cause;
      }
      if (editorIsActive()) onDone();
    } catch (cause) {
      if (editorIsActive()) {
        setStatus('failed');
        setError(cause instanceof MediaEditError ? cause.message : strings.failed);
      }
    } finally {
      saveHandle?.finish();
      submitInFlight.current = false;
    }
  };

  const handleEscape = (event: KeyboardEvent) => {
    if (!matchesHotkey('escape', event.nativeEvent) || composing(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!submitInFlight.current) onDone();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (submitInFlight.current || composing(event.nativeEvent)) return;
    if (emoticonQuery && emoticonsShown && matchesHotkey('enter', event.nativeEvent)) {
      event.preventDefault();
      return;
    }
    if (
      matchesHotkey(enterForNewline || mobileOrTablet() ? 'mod+enter' : 'enter', event.nativeEvent)
    ) {
      event.preventDefault();
      void save();
    }
  };

  const isImage = content.msgtype === MsgType.Image;
  const spoiler = isImage && content[MEDIA_SPOILER_PROPERTY] === true;
  const info = isRecord(content.info) ? content.info : undefined;
  const filename = stagedFile ? stagedFile.name : getMediaFilename(content);
  const mimeType = stagedFile ? stagedFile.type : info?.mimetype;
  const size = stagedFile ? stagedFile.size : info?.size;
  const details = [
    typeof mimeType === 'string' && mimeType ? revealDirectionControls(mimeType) : undefined,
    typeof size === 'number' && Number.isFinite(size) && size >= 0 ? bytesToSize(size) : undefined,
    spoiler && (!stagedFile || isImageFile(stagedFile)) ? strings.spoiler : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Box
      direction="Column"
      gap="200"
      onKeyDown={handleEscape}
      style={{ paddingBlock: config.space.S100 }}
    >
      <Box alignItems="Center" wrap="Wrap" gap="200">
        {stagedFile && isImageFile(stagedFile) && (
          <ReplacementPreview file={stagedFile} spoiler={spoiler} />
        )}
        <Box direction="Column" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          {stagedFile && (
            <Text size="T300" priority="300">
              {strings.replacement}
            </Text>
          )}
          <Text size="T200" dir="auto">
            {revealDirectionControls(filename)}
          </Text>
          {details && (
            <Text size="T300" priority="300">
              {details}
            </Text>
          )}
        </Box>
        <input
          type="file"
          hidden
          ref={fileInput}
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file && !submitInFlight.current) setStagedFile(file);
            event.currentTarget.value = '';
          }}
        />
        <Button
          type="button"
          size="300"
          variant="Secondary"
          fill="Soft"
          disabled={busy}
          onClick={() => fileInput.current?.click()}
        >
          <Text size="B300">{isImage ? strings.replaceImage : strings.replaceFile}</Text>
        </Button>
        {stagedFile && (
          <Button
            type="button"
            size="300"
            variant="Secondary"
            fill="Soft"
            disabled={busy}
            onClick={() => setStagedFile(undefined)}
          >
            <Text size="B300">{strings.revert}</Text>
          </Button>
        )}
      </Box>
      {!busy && emoticonQuery && (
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
        editableName="MediaMessageEditor"
        styleMarkdown={isMarkdown}
        linkSchemes={linkSchemes}
        ariaLabel={strings.caption}
        placeholder={strings.captionPlaceholder}
        readOnly={busy}
        maxHeight="40vh"
        onKeyDown={handleKeyDown}
        onKeyUp={syncEmoticonQuery}
      />
      {status === 'failed' && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {error}
        </Text>
      )}
      <EditorButtons busy={busy} onSave={() => void save()} onCancel={onDone} />
    </Box>
  );
}
