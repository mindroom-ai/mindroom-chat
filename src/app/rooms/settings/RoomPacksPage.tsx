import { KitButton } from '../../ui/kit/Button';
import { CriticalButtonSpinner } from '../../ui/kit/CriticalButtonSpinner';
import { FieldCompanionButton, SquareButton } from '../../ui/kit/Button.css';
import { FieldCompanion } from '../../ui/kit/Fields.css';
import { TextField } from '../../ui/kit/TextField';
import React, { type FormEvent, useMemo, useState, useSyncExternalStore } from 'react';
import { Box, Icon, Icons, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { ImagePackView } from '../../emoji/packs/ImagePackView';
import { PackAvatar } from '../../emoji/packs/PackMetaEditor';
import { getPackSubmission } from '../../emoji/custom/packSubmission';
import { SettingTile } from '../../ui/SettingTile';
import { useAlive } from '../../lib/hooks/useAlive';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomImagePacks } from '../../emoji/useImagePacks';
import { ImageUsage, type PackAddress } from '../../emoji/custom/types';
import { isDeletedPack, type ImagePack } from '../../emoji/custom/ImagePack';
import { nextPackStateKey } from '../../emoji/custom/utils';
import { SettingsCard } from '../../ui/settings/SettingsCard';
import { SettingsPageFrame } from '../../ui/settings/SettingsPageFrame';

const PACKS = 'featureUi.commonSettings.emojisStickers.roomPacks';

/**
 * The state key for a new pack: the empty key while the room has no live pack under it (the
 * pack other clients open first), else the next free number.
 */
const newPackStateKey = (liveKeys: string[]): string =>
  liveKeys.includes('') ? nextPackStateKey(liveKeys) : '';

/** A name field and Create, for those who may add packs to the room; opens the new pack. */
function NewPackForm({
  room,
  liveKeys,
  onCreated,
}: {
  room: Room;
  liveKeys: string[];
  onCreated: (address: PackAddress) => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const alive = useAlive();
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState(false);
  const trimmed = name.trim();

  const create = (evt: FormEvent<HTMLFormElement>) => {
    evt.preventDefault();
    if (!trimmed || creating) return;
    const stateKey = newPackStateKey(liveKeys);
    setCreating(true);
    setFailed(false);
    const address = { roomId: room.roomId, stateKey };
    getPackSubmission(client, address)
      .submit((fresh) =>
        isDeletedPack(fresh) ? { pack: { display_name: trimmed }, images: {} } : undefined
      )
      .then(
        (applied) => {
          if (!alive()) return;
          if (!applied) {
            setFailed(true);
            return;
          }
          setName('');
          onCreated(address);
        },
        () => alive() && setFailed(true)
      )
      .finally(() => alive() && setCreating(false));
  };

  return (
    <SettingTile
      title={t(`${PACKS}.newPack`)}
      description={t(`${PACKS}.addYourOwnEmojiAndStickerPack`)}
    >
      <Box as="form" gap="200" alignItems="Center" onSubmit={create}>
        <Box grow="Yes" direction="Column" style={{ minInlineSize: 0 }}>
          <TextField
            className={FieldCompanion}
            value={name}
            onChange={(evt) => setName(evt.currentTarget.value)}
            aria-label={t(`${PACKS}.name`)}
            placeholder={t(`${PACKS}.name`)}
            size="sm"
          />
        </Box>
        <KitButton
          className={FieldCompanionButton}
          type="submit"
          tone="success"
          disabled={!trimmed || creating}
        >
          <Text as="span" size="B300">
            {t(`${PACKS}.create`)}
          </Text>
        </KitButton>
      </Box>
      {failed && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {t('featureUi.settings.emojisStickers.globalPacks.failedToApplyChangesPleaseTryAgain')}
        </Text>
      )}
    </SettingTile>
  );
}

type PackTileProps = {
  pack: ImagePack;
  canEdit: boolean;
  marked: boolean;
  onView: () => void;
  onToggleMark: () => void;
};

/** One pack: avatar, name and image count, View, and for editors a way to mark it for deletion. */
function PackTile({ pack, canEdit, marked, onView, onToggleMark }: PackTileProps) {
  const { t } = useTranslation();
  const name = pack.meta.name ?? t(`${PACKS}.unknown`);
  const avatar = pack.getAvatarUrl(ImageUsage.Emoticon) ?? pack.getAvatarUrl(ImageUsage.Sticker);
  return (
    <SettingTile
      before={
        <Box style={{ opacity: marked ? 0.5 : 1 }}>
          <PackAvatar mxc={avatar} name={name} size="300" />
        </Box>
      }
      title={<span style={marked ? { textDecoration: 'line-through' } : undefined}>{name}</span>}
      after={
        <Box gap="200" alignItems="Center">
          {!marked && (
            <KitButton className={FieldCompanionButton} onClick={onView}>
              <Text as="span" size="B300">
                {t(`${PACKS}.view`)}
              </Text>
            </KitButton>
          )}
          {(canEdit || marked) &&
            (marked ? (
              <KitButton className={FieldCompanionButton} onClick={onToggleMark}>
                <Text as="span" size="B300">
                  {t('sharedUi.imageTile.undo')}
                </Text>
              </KitButton>
            ) : (
              <KitButton
                className={`${FieldCompanionButton} ${SquareButton}`}
                tone="critical"
                fill="None"
                aria-label={t(`${PACKS}.deletePack`, { name })}
                title={t(`${PACKS}.delete`)}
                onClick={onToggleMark}
              >
                <Icon size="50" src={Icons.Delete} />
              </KitButton>
            ))}
        </Box>
      }
    />
  );
}

// A critical tinted bar, like the pack view's warning bar for pending edits. Built on use, so the
// theme variables are read once the app has loaded them.
const confirmBarStyle = (): React.CSSProperties => {
  const tint = color.Critical;
  return {
    background: tint.Container,
    color: tint.OnContainer,
    border: `${config.borderWidth.B300} solid ${tint.ContainerLine}`,
    borderRadius: config.radii.R400,
    paddingBlock: config.space.S200,
    paddingInline: config.space.S300,
  };
};

/** The bar that asks to confirm deleting the marked packs. */
function DeletePacksBar({
  count,
  canEdit,
  deleting,
  failed,
  onCancel,
  onDelete,
}: {
  count: number;
  canEdit: boolean;
  deleting: boolean;
  failed: boolean;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Box direction="Column" gap="200" style={confirmBarStyle()}>
      <Box alignItems="Center" gap="200" wrap="Wrap">
        <Box grow="Yes">
          <Text size="T300">{t(`${PACKS}.deleteSelectedPacks`, { count })}</Text>
        </Box>
        <Box gap="200">
          <KitButton disabled={deleting} onClick={onCancel}>
            <Text as="span" size="B300">
              {t(`${PACKS}.cancel`)}
            </Text>
          </KitButton>
          <KitButton
            fill="Solid"
            tone="critical"
            disabled={deleting || !canEdit}
            before={deleting ? <CriticalButtonSpinner size="100" /> : undefined}
            onClick={onDelete}
          >
            <Text as="span" size="B300">
              {t(`${PACKS}.delete`)}
            </Text>
          </KitButton>
        </Box>
      </Box>
      {failed && (
        <Text size="T200" role="alert">
          {t(`${PACKS}.failedToRemovePacksPleaseTryAgain`)}
        </Text>
      )}
    </Box>
  );
}

/**
 * The room's emoji and sticker packs: create one, open one in the pack view, or delete some. A
 * deleted pack keeps its state event with empty content, which every client reads as no pack.
 */
export function RoomPacksPage({ room, requestClose }: { room: Room; requestClose: () => void }) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const alive = useAlive();
  const packs = useRoomImagePacks(room);
  // Permission is room-wide; observe it through the same writer as the first pack.
  const writer = getPackSubmission(client, { roomId: room.roomId, stateKey: '' });
  const canEdit = useSyncExternalStore(writer.subscribe, writer.mayEdit);
  const [viewing, setViewing] = useState<PackAddress>();
  const [marked, setMarked] = useState<ReadonlySet<string>>(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const live = useMemo(() => packs.filter((pack) => !pack.deleted), [packs]);
  const liveKeys = useMemo(() => live.map((pack) => pack.address?.stateKey ?? ''), [live]);
  const title = t('featureUi.roomSettings.navigation.emojisStickers');
  // A mark names a state event, not whichever pack next occupies its key.
  const markedPacks = live.filter((pack) => pack.id && marked.has(pack.id));
  if (markedPacks.length < marked.size) setMarked(new Set(markedPacks.map((pack) => pack.id)));

  if (viewing) {
    return <ImagePackView address={viewing} requestClose={() => setViewing(undefined)} />;
  }

  const toggleMark = (id: string) =>
    setMarked((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const deleteMarked = () => {
    if (deleting || !writer.mayEdit()) return;
    setDeleting(true);
    setDeleteFailed(false);
    void Promise.allSettled(
      markedPacks.map(async ({ address, id, content }) => {
        const submission = getPackSubmission(client, address);
        const selected = () => submission.event()?.getId() === id;
        const applied =
          selected() &&
          (await submission.submit((fresh) =>
            selected() && arePlainValuesEqual(fresh, content) ? {} : undefined
          ));
        return applied ? id : undefined;
      })
    ).then((results) => {
      if (!alive()) return;
      const acknowledged = new Set(
        results.flatMap((result) =>
          result.status === 'fulfilled' && result.value ? [result.value] : []
        )
      );
      setMarked((previous) => new Set([...previous].filter((id) => !acknowledged.has(id))));
      setDeleteFailed(acknowledged.size !== results.length);
      setDeleting(false);
    });
  };

  return (
    <SettingsPageFrame title={title} requestClose={requestClose}>
      {canEdit && (
        <SettingsCard>
          <NewPackForm room={room} liveKeys={liveKeys} onCreated={setViewing} />
        </SettingsCard>
      )}
      <Box direction="Column" gap="100">
        <Text size="L400" data-settings-heading="">
          {t(`${PACKS}.packs`)}
        </Text>
        <Box direction="Column" gap="200">
          {markedPacks.length > 0 && (
            <DeletePacksBar
              count={markedPacks.length}
              canEdit={canEdit}
              deleting={deleting}
              failed={deleteFailed}
              onCancel={() => setMarked(new Set())}
              onDelete={deleteMarked}
            />
          )}
          <SettingsCard>
            {live.length === 0 ? (
              <SettingTile
                title={t(`${PACKS}.noPacks`)}
                description={t(`${PACKS}.thereAreNoEmojiOrStickerPacks`)}
              />
            ) : (
              live.map((pack) => {
                const stateKey = pack.address?.stateKey ?? '';
                return (
                  <PackTile
                    key={stateKey}
                    pack={pack}
                    canEdit={canEdit && !!pack.id}
                    marked={marked.has(pack.id)}
                    onView={() => setViewing({ roomId: room.roomId, stateKey })}
                    onToggleMark={() => toggleMark(pack.id)}
                  />
                );
              })
            )}
          </SettingsCard>
        </Box>
      </Box>
    </SettingsPageFrame>
  );
}
