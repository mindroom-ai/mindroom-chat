import { useTranslation } from 'react-i18next';
import { useId, useMemo, useState } from 'react';
import { Button, Input, Text } from 'folds';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { formatCallOffset } from '../../../lib/time';
import { clipTurnText, type CallTranscript } from '../../../matrix/protocol/callTranscript';
import { SheetScrollArea } from '../../../ui/DialogChrome';
import { InsetField, SheetRow } from '../../../ui/DialogChrome.css';
import { ownDirectionBlock } from '../../../ui/directional';
import { excerptSpeakerResolver, formatExcerpt } from './formatExcerpt';
import { ExcerptPreview } from './ExcerptPreview';
import { ShareRoomPicker } from './ShareRoomPicker';
import type { ShareRoomCandidate } from './roomCandidates';
import {
  clearTurns,
  selectAllTurns,
  selectTurnRange,
  selectUnassignedTurns,
  toggleTurn,
  type ExcerptDraft,
} from './segments';
import * as css from './CallTranscriptShareDialog.css';

type ExcerptEditorProps = {
  mx: MatrixClient;
  sourceRoom: Room;
  transcript: CallTranscript;
  drafts: readonly ExcerptDraft[];
  draft: ExcerptDraft;
  onEdit: (patch: Partial<Omit<ExcerptDraft, 'id'>>) => void;
  rooms: readonly ShareRoomCandidate[];
  sourceEncrypted: boolean;
};

export function ExcerptEditor({
  mx,
  sourceRoom,
  transcript,
  drafts,
  draft,
  onEdit,
  rooms,
  sourceEncrypted,
}: ExcerptEditorProps) {
  const { t, i18n } = useTranslation();
  const { language } = i18n;
  const titleId = useId();
  const [anchor, setAnchor] = useState<number>();
  // The SDK mutates rooms in place. The picker list refreshes when room state changes.
  const resolveSpeaker = useMemo(() => {
    void rooms;
    return excerptSpeakerResolver(t, sourceRoom);
  }, [rooms, sourceRoom, t]);
  const { turns, moreTurns } = transcript;
  const { selectedIndices } = draft;
  const preview = useMemo(() => {
    void rooms;
    return draft.selectedIndices.size
      ? formatExcerpt(t, sourceRoom, transcript, draft, language)
      : undefined;
  }, [draft, language, rooms, sourceRoom, t, transcript]);
  const replaceSelection = (selection: ReadonlySet<number>) => {
    setAnchor(undefined);
    onEdit({ selectedIndices: selection });
  };
  return (
    <div className={css.Editor}>
      <div className={css.Stack}>
        <label className={css.Stack} htmlFor={titleId}>
          <Text as="span" size="T200">
            {t('featureUi.transcriptSharing.title')}
          </Text>
          <Input
            id={titleId}
            className={InsetField}
            dir="auto"
            value={draft.title}
            onChange={(event) => onEdit({ title: event.target.value })}
          />
        </label>
        <label className={css.Stack}>
          <Text as="span" size="T200">
            {t('featureUi.transcriptSharing.note')}
          </Text>
          <textarea
            className={css.Note}
            dir="auto"
            rows={2}
            value={draft.note}
            onChange={(event) => onEdit({ note: event.target.value })}
          />
        </label>
        <Text size="H6" as="h3">
          {t('featureUi.transcriptSharing.turns')}
        </Text>
        <div className={css.Controls}>
          <Button
            size="300"
            type="button"
            variant="Secondary"
            fill="Soft"
            onClick={() => replaceSelection(selectAllTurns(turns.length))}
          >
            {t('featureUi.transcriptSharing.selectAll')}
          </Button>
          <Button
            size="300"
            type="button"
            variant="Secondary"
            fill="Soft"
            onClick={() => replaceSelection(clearTurns())}
          >
            {t('featureUi.transcriptSharing.clear')}
          </Button>
          <Button
            size="300"
            type="button"
            variant="Secondary"
            fill="Soft"
            onClick={() => replaceSelection(selectUnassignedTurns(drafts, draft.id, turns.length))}
          >
            {t('featureUi.transcriptSharing.selectUnassigned')}
          </Button>
        </div>
        <SheetScrollArea className={css.Checklist} chainOverscroll>
          {turns.map(({ sender, text, offsetSeconds }, index) => {
            const speaker = resolveSpeaker(sender);
            return (
              // The transcript's immutable turn index is also its selection identity.
              // eslint-disable-next-line react/no-array-index-key
              <label className={`${SheetRow} ${css.Turn}`} key={index}>
                <input
                  type="checkbox"
                  aria-label={`${t('featureUi.transcriptSharing.turn', { number: index + 1 })}: ${speaker}`}
                  checked={selectedIndices.has(index)}
                  onChange={({ nativeEvent }) => {
                    if (
                      anchor !== undefined &&
                      nativeEvent instanceof MouseEvent &&
                      nativeEvent.shiftKey
                    ) {
                      onEdit({ selectedIndices: selectTurnRange(selectedIndices, anchor, index) });
                    } else {
                      setAnchor(index);
                      onEdit({ selectedIndices: toggleTurn(selectedIndices, index) });
                    }
                  }}
                />
                <span className={css.TurnText}>
                  <span>
                    <bdi>
                      <strong>{speaker}</strong>
                    </bdi>
                    {offsetSeconds !== undefined && (
                      <>
                        {' '}
                        ·{' '}
                        <time dateTime={`PT${offsetSeconds}S`}>
                          {formatCallOffset(offsetSeconds)}
                        </time>
                      </>
                    )}
                  </span>
                  <Text as="span" size="T200" {...ownDirectionBlock}>
                    {clipTurnText(text, 180).text}
                  </Text>
                </span>
              </label>
            );
          })}
        </SheetScrollArea>
        {moreTurns !== undefined && (
          <Text as="p" size="T200">
            {t('featureUi.transcriptSharing.missingTurns', { count: moreTurns })}
          </Text>
        )}
      </div>
      <div className={css.Stack}>
        <ShareRoomPicker
          mx={mx}
          rooms={rooms}
          sourceEncrypted={sourceEncrypted}
          selectedId={draft.destinationRoomId}
          onSelect={(destinationRoomId) => onEdit({ destinationRoomId })}
        />
        <Text as="h3" size="H6">
          {t('featureUi.transcriptSharing.preview')}
        </Text>
        {preview ? (
          <ExcerptPreview content={preview} />
        ) : (
          <Text as="p" size="T200">
            {t('featureUi.transcriptSharing.previewEmpty')}
          </Text>
        )}
      </div>
    </div>
  );
}
