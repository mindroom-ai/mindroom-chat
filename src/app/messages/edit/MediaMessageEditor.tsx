import { Box, Button, Text, color, config } from 'folds';
import { MsgType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { CustomEditor, useEditor } from '../../editor/Editor';
import { bytesToSize } from '../../lib/common';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { isRecord } from '../../lib/isRecord';
import { mobileOrTablet } from '../../lib/user-agent';
import { isClientClosed } from '../../matrix/client/closeClient';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaConfig } from '../../matrix/hooks/useMediaConfig';
import { discardFailedLocalEcho } from '../../matrix/protocol/pendingLocalEcho';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { settingsAtom } from '../../preferences/settings';
import { useSettingValue } from '../../preferences/useSettingValue';
import { matchesHotkey } from '../../shortcuts/shortcuts';
import { revealDirectionControls } from '../../ui/directional';
import { getFormattedMessageBody, getMediaCaption } from '../content/bodyUrls';
import { EditorButtons } from './EditorButtons';
import { isEditableMediaContent, type EditableMediaContent } from './canEditMessageEvent';
import { getEditedContent, getEditorDocument, isUnchanged } from './editorContent';
import {
  MediaEditError,
  applyCaptionToMediaContent,
  assertMediaEditEncryptionSafe,
  assertMediaEditEventEncryptionSafe,
  buildCaptionOnlyMediaContent,
  buildMediaEditEnvelope,
  getMediaFilename,
  isImageFile,
  readMentions,
  uploadReplacementMedia,
  type MediaCaption,
} from './mediaEdit';
import { MediaEditScope } from './mediaEditScope';
import { mediaEditStrings as strings } from './strings';
import { useEditEmoticons } from './useEditEmoticons';
import {
  isSameEditableRevision,
  resolveEditableRevisionState,
  type EditableRevision,
} from './useEditableContent';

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

const originalCaption = (content: EditableMediaContent): MediaCaption => ({
  plain: getMediaCaption(content) ?? '',
  html: getFormattedMessageBody(content),
  preserveHtml: true,
  mentions: readMentions(content['m.mentions']),
});

export function MediaMessageEditor({
  room,
  mEvent,
  content,
  revision,
  onDone,
}: {
  room: Room;
  mEvent: MatrixEvent;
  content: EditableMediaContent;
  revision: EditableRevision;
  onDone: () => void;
}) {
  const client = useMatrixClient();
  const uploadLimit = useMediaConfig()['m.upload.size'];
  const editor = useEditor();
  const isMarkdown = useSettingValue(settingsAtom, 'isMarkdown');
  const enterForNewline = useSettingValue(settingsAtom, 'enterForNewline');
  const linkSchemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  const composing = useComposingCheck();
  const [startDocument] = useState(() =>
    getEditorDocument(getMediaCaption(content) ? content : {}, isMarkdown, linkSchemes)
  );
  const [openedRevision] = useState(revision);
  const [startSnapshot] = useState(() => JSON.stringify(startDocument));
  const [stagedFile, setStagedFile] = useState<File>();
  const fileInput = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<'editing' | 'saving' | { failed: string }>('editing');
  const busy = status === 'saving';
  const submitInFlight = useRef(false);
  const mounted = useRef(false);
  const editScope = useContext(MediaEditScope);
  const rowEventId = mEvent.getId();

  const emoticons = useEditEmoticons(editor, room.roomId);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(
    () => (rowEventId ? editScope?.retainRow(rowEventId) : undefined),
    [editScope, rowEventId]
  );

  useEffect(() => {
    Transforms.select(editor, Editor.end(editor, []));
    ReactEditor.focus(editor);
  }, [editor]);

  const save = async () => {
    if (submitInFlight.current || !mounted.current || isClientClosed(client)) return;
    const eventId = mEvent.getId();
    let saveHandle: ReturnType<NonNullable<typeof editScope>['beginSave']> | undefined;
    const saveIsActive = () =>
      !isClientClosed(client) && (saveHandle ? !saveHandle.signal.aborted : mounted.current);
    const editorIsActive = () => mounted.current && saveIsActive();
    const beginActiveSave = () => {
      if (isClientClosed(client)) return false;
      saveHandle = eventId ? editScope?.beginSave(eventId) : undefined;
      return saveIsActive();
    };
    const requireRevision = (expected: EditableRevision) => {
      const latest = resolveEditableRevisionState(room, mEvent);
      if (
        !latest ||
        !isSameEditableRevision(expected, latest.revision) ||
        !isEditableMediaContent(latest.content)
      ) {
        throw new MediaEditError(strings.targetUnavailable);
      }
      return { revision: latest.revision, content: latest.content };
    };
    submitInFlight.current = true;
    try {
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
              { body: original.plain, format: content.format, formatted_body: original.html },
              edited
            )
          : !edited);
      if (!stagedFile && untouched) {
        onDone();
        return;
      }
      const caption: MediaCaption = untouched
        ? original
        : {
            plain: edited?.body ?? '',
            html: edited?.formatted_body,
            mentions: edited?.['m.mentions'],
          };
      const originalContent = mEvent.getOriginalContent();
      const startRevision = requireRevision(openedRevision);
      const change = stagedFile
        ? { kind: 'replacement' as const, file: stagedFile }
        : {
            kind: 'caption' as const,
            content: buildCaptionOnlyMediaContent(startRevision.content, originalContent, caption),
          };
      // A caption equal to the filename is the same as no caption.
      if (change.kind === 'caption' && !original.plain && !getMediaCaption(change.content)) {
        onDone();
        return;
      }
      if (!beginActiveSave()) return;
      setStatus('saving');
      emoticons.close();

      await assertMediaEditEncryptionSafe(
        client,
        room,
        mEvent,
        startRevision.revision.event,
        startRevision.content,
        saveHandle?.signal
      );
      if (!saveIsActive()) return;
      let activeRevision = requireRevision(startRevision.revision);
      assertMediaEditEventEncryptionSafe(
        room,
        mEvent,
        activeRevision.revision.event,
        activeRevision.content
      );

      let newContent;
      if (change.kind === 'replacement') {
        const uploaded = await uploadReplacementMedia(client, room, change.file, {
          preserveSpoiler: activeRevision.content[MEDIA_SPOILER_PROPERTY] === true,
          signal: saveHandle?.signal,
          uploadLimit,
        });
        if (!saveIsActive()) return;
        activeRevision = requireRevision(activeRevision.revision);
        newContent = applyCaptionToMediaContent(
          uploaded,
          change.file.name,
          caption,
          originalContent
        );
      } else {
        newContent = change.content;
      }

      await assertMediaEditEncryptionSafe(
        client,
        room,
        mEvent,
        activeRevision.revision.event,
        newContent,
        saveHandle?.signal
      );
      if (!saveIsActive()) return;
      const sendRevision = requireRevision(activeRevision.revision);
      assertMediaEditEventEncryptionSafe(
        room,
        mEvent,
        sendRevision.revision.event,
        sendRevision.content,
        newContent
      );
      if (change.kind === 'replacement' && room.hasEncryptionStateEvent() && !newContent.file)
        throw new MediaEditError(strings.encryptionFailed);
      const envelope = buildMediaEditEnvelope(mEvent, newContent, sendRevision.content);
      const txnId = client.makeTxnId();
      if (!saveIsActive()) return;
      try {
        await client.sendMessage(
          room.roomId,
          mEvent.threadRootId ?? null,
          envelope as never,
          txnId
        );
      } catch (cause) {
        // The editor owns retries; a failed edit must not stay applied to the message.
        if (!isClientClosed(client)) discardFailedLocalEcho(client, room.getEventForTxnId(txnId));
        throw cause;
      }
      if (editorIsActive()) onDone();
    } catch (cause) {
      if (editorIsActive()) {
        setStatus({ failed: cause instanceof MediaEditError ? cause.message : strings.failed });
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
    if (emoticons.open && matchesHotkey('enter', event.nativeEvent)) {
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
      {!busy && emoticons.menu}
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
        onKeyUp={() => {
          if (!submitInFlight.current) emoticons.sync();
        }}
      />
      {typeof status === 'object' && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {status.failed}
        </Text>
      )}
      <EditorButtons busy={busy} onSave={() => void save()} onCancel={onDone} />
    </Box>
  );
}
