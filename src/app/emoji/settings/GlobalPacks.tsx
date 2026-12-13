import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Checkbox, Text, color } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { SheetFooter, SheetTitleBar } from '../../ui/DialogChrome.css';
import { Dialog, Header } from '../../ui/glass/GlassPrimitives';
import { ModalLayer } from '../../ui/ModalLayer';
import { KitButton } from '../../ui/kit/Button';
import * as sheetCss from '../../ui/kit/FormSheet.css';
import { SheetActions } from '../../ui/kit/PropertyList';
import { PageScroll } from '../../ui/page/PageScroll';
import { glassDenseOverBackdrop } from '../../ui/styles/Glass.css';
import { SettingTile } from '../../ui/SettingTile';
import { useAccountData } from '../../matrix/hooks/useAccountData';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { type EmoteRoomsContent, ImageUsage } from '../custom/types';
import { type ImagePack } from '../custom/ImagePack';
import { getRoomImagePacks } from '../custom/utils';
import { PackAvatar } from '../packs/PackMetaEditor';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { SettingsCard } from '../../ui/settings/SettingsCard';
import { revealDirectionControls } from '../../ui/directional';

const GLOBAL = 'featureUi.settings.emojisStickers.globalPacks';

/** The pack's avatar, else its first emoji or sticker. */
const packAvatar = (pack: ImagePack): string | undefined =>
  pack.getAvatarUrl(ImageUsage.Emoticon) ?? pack.getAvatarUrl(ImageUsage.Sticker);

/** `roomId` and state key of a pack, as one string. */
const packId = (roomId: string, stateKey: string) => JSON.stringify([roomId, stateKey]);
const parsePackId = (id: string) => JSON.parse(id) as [roomId: string, stateKey: string];

/** The packs the account uses in every room, as ids, from `im.ponies.emote_rooms`. */
const useChosenPackIds = (): Set<string> => {
  const event = useAccountData(AccountDataEvent.PoniesEmoteRooms);
  return useMemo(() => {
    const rooms = event?.getContent<EmoteRoomsContent>()?.rooms;
    const ids = new Set<string>();
    if (!rooms || typeof rooms !== 'object') return ids;
    Object.entries(rooms).forEach(([roomId, keys]) => {
      if (keys && typeof keys === 'object') {
        Object.keys(keys).forEach((stateKey) => ids.add(packId(roomId, stateKey)));
      }
    });
    return ids;
  }, [event]);
};

/** The joined rooms that hold at least one pack, with those packs. */
const useRoomsWithPacks = (): Array<{ room: Room; packs: ImagePack[] }> => {
  const client = useMatrixClient();
  return client
    .getRooms()
    .filter((room) => room.getMyMembership() === 'join')
    .map((room) => ({ room, packs: getRoomImagePacks(room).filter((pack) => !pack.deleted) }))
    .filter(({ packs }) => packs.length > 0)
    .sort((a, b) => a.room.name.localeCompare(b.room.name));
};

function RoomPackGroup({
  room,
  packs,
  chosen,
  disabled,
  onToggle,
}: {
  room: Room;
  packs: ImagePack[];
  chosen: Set<string>;
  disabled: boolean;
  onToggle: (id: string) => void;
}) {
  const { t } = useTranslation();
  const name = revealDirectionControls(useRoomName(room));
  return (
    <Box direction="Column" gap="100">
      <Text size="L400" data-settings-heading="">
        {name}
      </Text>
      <SettingsCard>
        {packs.map((pack) => {
          const id = packId(room.roomId, pack.address?.stateKey ?? '');
          const label = pack.meta.name ?? t(`${GLOBAL}.unknown`);
          return (
            <SettingTile
              key={id}
              before={<PackAvatar mxc={packAvatar(pack)} name={label} size="300" />}
              title={label}
              after={
                <Checkbox
                  variant="Success"
                  aria-label={label}
                  checked={chosen.has(id)}
                  disabled={disabled}
                  // folds' Checkbox types leave out onChange; a click toggles the choice.
                  readOnly
                  onClick={() => onToggle(id)}
                />
              }
            />
          );
        })}
      </SettingsCard>
    </Box>
  );
}

/** Picks the room packs to use everywhere; Save writes the choice to the account. */
function RoomPacksChooser({ requestClose }: { requestClose: () => void }) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const saved = useChosenPackIds();
  const groups = useRoomsWithPacks();
  const [chosen, setChosen] = useState(() => new Set(saved));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const toggle = (id: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const save = () => {
    if (saving) return;
    const rooms: Record<string, Record<string, object>> = {};
    chosen.forEach((id) => {
      const [roomId, stateKey] = parsePackId(id);
      rooms[roomId] = { ...rooms[roomId], [stateKey]: {} };
    });
    setSaving(true);
    setFailed(false);
    // The SDK waits for a sync echo; dismissal must not depend on it arriving.
    void client.setAccountData(AccountDataEvent.PoniesEmoteRooms as never, { rooms } as never).then(
      () => {
        if (mounted.current) requestClose();
      },
      () => {
        if (!mounted.current) return;
        setFailed(true);
        setSaving(false);
      }
    );
  };

  const title = t(`${GLOBAL}.roomPacks`);
  // Unlike FormSheet on phones, ModalLayer pauses the enclosing Settings dialog's focus trap.
  return (
    <ModalLayer aria-label={title} onClose={requestClose}>
      <Dialog className={classNames(sheetCss.Sheet, glassDenseOverBackdrop)}>
        <PageScroll
          header={
            <Header size="500" className={SheetTitleBar}>
              <Box grow="Yes">
                <Text as="h2" size="H4">
                  {title}
                </Text>
              </Box>
              <DialogCloseButton label={t(`${GLOBAL}.close`)} onClick={requestClose} />
            </Header>
          }
        >
          <Box className={sheetCss.Content} direction="Column" gap="500">
            {groups.length === 0 ? (
              <SettingTile
                title={t(`${GLOBAL}.noPacks`)}
                description={t(`${GLOBAL}.packFromRoomsWillAppearHereYou`)}
              />
            ) : (
              groups.map(({ room, packs }) => (
                <RoomPackGroup
                  key={room.roomId}
                  room={room}
                  packs={packs}
                  chosen={chosen}
                  disabled={saving}
                  onToggle={toggle}
                />
              ))
            )}
          </Box>
        </PageScroll>
        <div className={SheetFooter}>
          <SheetActions>
            {failed && (
              <Text size="T200" role="alert" style={{ color: color.Critical.Main, flexGrow: 1 }}>
                {t(`${GLOBAL}.failedToApplyChangesPleaseTryAgain`)}
              </Text>
            )}
            <KitButton
              tone="primary"
              size="sm"
              disabled={saving || groups.length === 0}
              onClick={save}
            >
              {t(`${GLOBAL}.save`)}
            </KitButton>
          </SheetActions>
        </div>
      </Dialog>
    </ModalLayer>
  );
}

/** The room packs the account uses in every room, and the dialog that picks them. */
export function GlobalPacks({ onViewPack }: { onViewPack: (pack: ImagePack) => void }) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const chosen = useChosenPackIds();
  const [choosing, setChoosing] = useState(false);
  const favorites = useMemo(
    () =>
      [...chosen].flatMap((id) => {
        const [roomId, stateKey] = parsePackId(id);
        const room = client.getRoom(roomId);
        const pack = room
          ? getRoomImagePacks(room).find((item) => item.address?.stateKey === stateKey)
          : undefined;
        return pack && !pack.deleted ? [pack] : [];
      }),
    [chosen, client]
  );

  return (
    <Box direction="Column" gap="100">
      <Text size="L400" data-settings-heading="">
        {t(`${GLOBAL}.favoritePacks`)}
      </Text>
      <SettingsCard>
        <SettingTile
          focusId="favoritePacks"
          title={t(`${GLOBAL}.selectPack`)}
          description={t(`${GLOBAL}.pickEmojisAndStickersPackFromRooms`)}
          after={
            <KitButton size="sm" onClick={() => setChoosing(true)}>
              {t(`${GLOBAL}.select`)}
            </KitButton>
          }
        />
        {favorites.map((pack) => (
          <SettingTile
            focusId="favoritePacks"
            key={pack.id}
            before={<PackAvatar mxc={packAvatar(pack)} name={pack.meta.name ?? ''} size="300" />}
            title={pack.meta.name ?? t(`${GLOBAL}.unknown`)}
            after={
              <KitButton size="sm" onClick={() => onViewPack(pack)}>
                {t(`${GLOBAL}.view`)}
              </KitButton>
            }
          />
        ))}
      </SettingsCard>
      {choosing && <RoomPacksChooser requestClose={() => setChoosing(false)} />}
    </Box>
  );
}
