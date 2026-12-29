import { CSSProperties, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Spinner, Text, color, config } from 'folds';
import { EventTimeline, type MatrixClient } from 'matrix-js-sdk';
import { KitButton } from '../../ui/kit/Button';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { Page, PageContent, PageHeader } from '../../ui/page/Page';
import { PageScroll } from '../../ui/page/PageScroll';
import { SequenceCard } from '../../ui/SequenceCard';
import { SettingTile } from '../../ui/SettingTile';
import { scrollHeaderHeight } from '../../ui/page/scrollHeaderInset';
import { PhoneBackButton } from '../../ui/page/PhoneBackButton';
import { SettingsBreadcrumb } from '../../ui/settings/SettingsPageFrame';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { isMobileTouchPlatform } from '../../native/nativeSso';
import { SWIPE_PRIORITY } from '../../navigation/interactiveSwipe';
import { useEdgeSwipe } from '../../navigation/useEdgeSwipe';
import { readImagePackUpload } from './imagePackUpload';
import {
  addPackImages,
  changePackImage,
  changePackMeta,
  optionToUsage,
  packContentEqual,
  removePackImages,
  type UsageOption,
  usageToOption,
} from './packDraft';
import { PackAvatar, PackMetaEditor } from './PackMetaEditor';
import { PackImageRow } from './PackImageRow';
import { PACK_USAGE_OPTIONS, UsageSelector } from './UsageSelector';
import { useAccountData } from '../../matrix/hooks/useAccountData';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useStateEvents } from '../../matrix/hooks/useStateEvents';
import { useAlive } from '../../lib/hooks/useAlive';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { PackMetaReader } from '../custom/ImagePack';
import type { PackAddress, PackContent } from '../custom/types';
import { UploadStatus } from '../../matrix/state/upload';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { selectFile } from '../../lib/dom';
import { getAccountData, getStateEvent } from '../../matrix/room';

/** Where a room pack lives: the room and the state key of its `im.ponies.room_emotes` event. */
type ImagePackAddress = PackAddress;

const EMPTY_PACK: PackContent = {};

const readPack = (mx: MatrixClient, address: ImagePackAddress | undefined): PackContent => {
  if (!address) {
    return (
      (getAccountData(mx, AccountDataEvent.PoniesUserEmotes)?.getContent() as PackContent) ??
      EMPTY_PACK
    );
  }
  const room = mx.getRoom(address.roomId);
  if (!room) return EMPTY_PACK;
  return (
    getStateEvent(room, StateEvent.PoniesRoomEmotes, address.stateKey)?.getContent<PackContent>() ??
    EMPTY_PACK
  );
};

const canEditPack = (mx: MatrixClient, address: ImagePackAddress | undefined): boolean => {
  if (!address) return true;
  const state = mx.getRoom(address.roomId)?.getLiveTimeline().getState(EventTimeline.FORWARDS);
  return !!state?.maySendStateEvent(StateEvent.PoniesRoomEmotes, mx.getSafeUserId());
};

const useSavedPack = (mx: MatrixClient, address: ImagePackAddress | undefined) => {
  const room = address ? (mx.getRoom(address.roomId) ?? undefined) : undefined;
  // Subscribe to sync, but read from the same SDK store as Apply even on a forced refresh.
  useAccountData(AccountDataEvent.PoniesUserEmotes);
  useStateEvents(room, StateEvent.PoniesRoomEmotes);
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  return { saved: readPack(mx, address), refresh };
};

type PackEdit = { base: PackContent; content: PackContent };
type OpenForms = { image?: string; meta?: boolean };
type PendingEdits = { draft?: PackEdit; forms?: OpenForms & { base: PackContent } };

// Show the applied result only while the SDK still holds the snapshot it replaced.
const effectivePack = (saved: PackContent, applied: PackEdit | undefined): PackContent =>
  applied?.base === saved ? applied.content : saved;

type ImagePackViewProps = {
  /** A room pack, or undefined for the user's personal pack. */
  address: ImagePackAddress | undefined;
  /** Leaves the pack, back to the list it was opened from. */
  requestClose: () => void;
};

const warning = color.Warning;

/** The bar that sticks below the scrolling title while edits wait to be applied. */
const PENDING_BAR_STYLE: CSSProperties = {
  position: 'sticky',
  top: `calc(${scrollHeaderHeight} + ${config.space.S100})`,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  zIndex: 1,
  borderRadius: config.radii.R400,
  color: warning.OnContainer,
  background: warning.Container,
  border: `${config.borderWidth.B300} solid ${warning.ContainerLine}`,
};

// The same insets as the settings pages beside this view (settings.png).
const HEADER_INSET = { paddingInlineEnd: '1.5rem' };
const CONTENT_INSET = { paddingInlineEnd: '1.75rem' };
const CARD_STYLE = { padding: config.space.S300 };

/**
 * Shows an emoji and sticker pack. Who may edit it changes its name, avatar, attribution and
 * usage, uploads images, and edits or removes each image; the changes wait in a bar until
 * applied, so they go out as one event.
 */
export function ImagePackView({ address, requestClose }: ImagePackViewProps) {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const rootRef = useRef<HTMLDivElement>(null);
  // This nested view registers after the settings stage, so its Back wins at the same priority.
  useEdgeSwipe({
    direction: 'back',
    enabled: phone,
    within: rootRef,
    allowBodyStart: isMobileTouchPlatform(),
    bodyWithin: rootRef,
    priority: SWIPE_PRIORITY.OVERLAY,
    onSwipe: requestClose,
  });
  const canEdit = canEditPack(client, address);
  const { saved, refresh } = useSavedPack(client, address);
  const alive = useAlive();
  const [{ draft, forms }, setPending] = useState<PendingEdits>({});
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  // An applied pack shows until sync brings the saved one back, so the view never reverts.
  const [applied, setApplied] = useState<PackEdit>();
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string>();

  const appliedRef = useLatestRef(applied);
  const base = effectivePack(saved, applied);
  const stale = draft !== undefined && !packContentEqual(draft.base, base);
  const current = draft?.content ?? forms?.base ?? base;
  const images = Object.entries(current.images ?? {});
  const changed = draft !== undefined || removed.size > 0;
  const meta = current.pack ?? {};
  // An unnamed personal pack is the Personal Pack, as the emoji board calls it.
  const packName =
    new PackMetaReader(meta).name ??
    (address ? t('sharedUi.packMeta.unknown') : t('sharedUi.emojiBoard.personalPack'));
  // Like the board's rail: the pack's avatar, else its first image.
  const avatarMxc = meta.avatar_url ?? images.find(([, image]) => image.url)?.[1].url;

  // Keep the snapshot that supplied the form fields, even if sync arrives before Save.
  const setForms = (change: OpenForms) =>
    setPending((previous) => {
      const next = { base: previous.draft?.base ?? base, ...previous.forms, ...change };
      return { ...previous, forms: next.meta || next.image !== undefined ? next : undefined };
    });

  const edit = (change: (pack: PackContent) => PackContent | undefined, from = base) =>
    setPending((previous) => {
      const snapshot = previous.draft?.base ?? previous.forms?.base ?? from;
      const content = change(previous.draft?.content ?? snapshot);
      return content ? { ...previous, draft: { base: snapshot, content } } : previous;
    });

  const reset = () => {
    setPending({});
    setRemoved(new Set());
  };

  const setPackUsage = (option: UsageOption) =>
    edit((pack) => ({ ...pack, pack: { ...pack.pack, usage: optionToUsage(option) } }));

  const markRemoved = (shortcode: string, remove: boolean) =>
    setRemoved((previous) => {
      const next = new Set(previous);
      if (remove) next.add(shortcode);
      else next.delete(shortcode);
      return next;
    });

  const isTaken = (shortcode: string) =>
    Object.prototype.hasOwnProperty.call(current.images ?? {}, shortcode);

  const handleUpload = async () => {
    const files = await selectFile('image/*', true);
    if (files.length === 0) return;
    setUploading(true);
    setError(undefined);
    try {
      const uploaded = await Promise.all(
        files.map(async (file) => {
          const { content_uri: mxc } = await client.uploadContent(file, {
            name: file.name,
            type: file.type,
          });
          return readImagePackUpload({ file, mxc, status: UploadStatus.Success });
        })
      );
      if (!alive()) return;
      const entries = uploaded.flatMap((image) => {
        if (!image) return [];
        const { shortcode, ...content } = image;
        return [{ shortcode, image: content }];
      });
      edit(
        (pack) => addPackImages(pack, entries),
        effectivePack(readPack(client, address), appliedRef.current)
      );
    } catch {
      if (alive()) setError(t('sharedUi.imagePackContent.uploadFailed'));
    } finally {
      if (alive()) setUploading(false);
    }
  };

  const handleApply = async () => {
    if (!changed) return;
    const latest = readPack(client, address);
    const latestBase = effectivePack(latest, applied);
    if (draft && !packContentEqual(draft.base, latestBase)) {
      refresh();
      return;
    }
    const content = removePackImages(draft?.content ?? latestBase, removed);
    setSaving(true);
    setError(undefined);
    try {
      if (address) {
        await client.sendStateEvent(
          address.roomId,
          StateEvent.PoniesRoomEmotes as never,
          content as never,
          address.stateKey
        );
      } else {
        await client.setAccountData(AccountDataEvent.PoniesUserEmotes as never, content as never);
      }
      if (!alive()) return;
      setApplied({ base: latest, content });
      reset();
    } catch {
      if (alive()) setError(t('sharedUi.imagePackContent.failedToApplyChangesPleaseTryAgain'));
    } finally {
      if (alive()) setSaving(false);
    }
  };

  // Back leads to the settings page the pack opened from; phones use their pages' chevron.
  const backLabel = t('sharedUi.imagePackView.back');
  const back = phone ? (
    <PhoneBackButton onBack={requestClose} label={backLabel} />
  ) : (
    <IconButton variant="Surface" onClick={requestClose} aria-label={backLabel}>
      <Icon src={Icons.ArrowLeft} data-directional />
    </IconButton>
  );
  const header = (
    <PageHeader outlined={false} balance={phone} style={phone ? undefined : HEADER_INSET}>
      <Box grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
        {back}
        <SettingsBreadcrumb title={t('sharedUi.imagePackView.emojisStickers')} />
      </Box>
    </PageHeader>
  );

  return (
    <Page ref={rootRef}>
      <PageScroll header={header}>
        <PageContent style={CONTENT_INSET}>
          <Box direction="Column" gap="500">
            {changed && (
              <div style={PENDING_BAR_STYLE}>
                <Box alignItems="Center" gap="200" wrap="Wrap">
                  <Box grow="Yes">
                    <Text size="T300" role={stale ? 'alert' : undefined}>
                      {stale
                        ? t('sharedUi.imagePackContent.staleDraft')
                        : t('sharedUi.imagePackContent.changesSavedApplyWhenReady')}
                    </Text>
                  </Box>
                  <Box gap="200">
                    <KitButton type="button" tone="warning" disabled={saving} onClick={reset}>
                      <Text as="span" size="B300">
                        {t('sharedUi.imagePackContent.reset')}
                      </Text>
                    </KitButton>
                    <KitButton
                      fill="Solid"
                      type="button"
                      tone="success"
                      disabled={saving || stale}
                      onClick={() => void handleApply()}
                      before={
                        saving ? <Spinner size="100" variant="Success" fill="Solid" /> : undefined
                      }
                    >
                      <Text as="span" size="B300">
                        {t('sharedUi.imagePackContent.applyChanges')}
                      </Text>
                    </KitButton>
                  </Box>
                </Box>
              </div>
            )}
            {error && (
              <Text size="T300" role="alert" style={{ color: color.Critical.Main }}>
                {error}
              </Text>
            )}
            <Box direction="Column" gap="100">
              <Text size="L400" data-settings-heading="">
                {t('sharedUi.imagePackContent.pack')}
              </Text>
              <SequenceCard direction="Column" gap="400" style={CARD_STYLE}>
                {forms?.meta ? (
                  <PackMetaEditor
                    meta={meta}
                    onCancel={() => setForms({ meta: false })}
                    onSave={(changes) => {
                      edit((pack) => changePackMeta(pack, changes));
                      setForms({ meta: false });
                    }}
                  />
                ) : (
                  <Box alignItems="Center" gap="300">
                    <PackAvatar mxc={avatarMxc} name={packName} size="500" />
                    <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
                      <Text size="H5" truncate>
                        {packName}
                      </Text>
                      {meta.attribution && (
                        <Text size="T200" priority="300">
                          {meta.attribution}
                        </Text>
                      )}
                    </Box>
                    {canEdit && (
                      <KitButton type="button" onClick={() => setForms({ meta: true })}>
                        <Text as="span" size="B300">
                          {t('sharedUi.packMeta.edit')}
                        </Text>
                      </KitButton>
                    )}
                  </Box>
                )}
                <SettingTile
                  title={t('sharedUi.imagePackContent.imagesUsage')}
                  description={t(
                    'sharedUi.imagePackContent.selectHowTheImagesAreBeingUsedAsEmojisAsStickersOr'
                  )}
                  after={
                    <UsageSelector
                      value={usageToOption(meta.usage)}
                      options={PACK_USAGE_OPTIONS}
                      disabled={!canEdit}
                      onChange={setPackUsage}
                    />
                  }
                />
                {canEdit && (
                  <SettingTile
                    title={t('sharedUi.imagePackContent.uploadImages')}
                    description={t(
                      'sharedUi.imagePackContent.selectImagesFromYourStorageToUploadThemInPack'
                    )}
                    after={
                      <KitButton
                        type="button"
                        disabled={uploading}
                        onClick={() => void handleUpload()}
                        before={uploading ? <Spinner size="100" variant="Secondary" /> : undefined}
                      >
                        <Text as="span" size="B300">
                          {t('sharedUi.imagePackContent.select')}
                        </Text>
                      </KitButton>
                    }
                  />
                )}
              </SequenceCard>
            </Box>
            <Box direction="Column" gap="100">
              <Text size="L400" data-settings-heading="">
                {t('sharedUi.imagePackContent.images')}
              </Text>
              <SequenceCard direction="Column" gap="100" style={CARD_STYLE}>
                {images.length === 0 && (
                  <Text size="T300" priority="300">
                    {t('sharedUi.imagePackContent.noImages')}
                  </Text>
                )}
                {images.map(([shortcode, image]) => (
                  <PackImageRow
                    key={shortcode}
                    shortcode={shortcode}
                    image={image}
                    canEdit={canEdit}
                    removed={removed.has(shortcode)}
                    editing={forms?.image === shortcode}
                    isTaken={isTaken}
                    onEdit={() => setForms({ image: shortcode })}
                    onCancelEdit={() => setForms({ image: undefined })}
                    onSave={(changes) => {
                      edit((pack) => changePackImage(pack, shortcode, changes));
                      setForms({ image: undefined });
                    }}
                    onRemove={() => markRemoved(shortcode, true)}
                    onUndo={() => markRemoved(shortcode, false)}
                  />
                ))}
              </SequenceCard>
            </Box>
          </Box>
        </PageContent>
      </PageScroll>
    </Page>
  );
}
