import { CSSProperties, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Spinner, Text, color, config } from 'folds';
import { EventTimeline, type MatrixEvent } from 'matrix-js-sdk';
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
import { isDeletedPack, PackMetaReader } from '../custom/ImagePack';
import type { PackAddress, PackContent, PackImage } from '../custom/types';
import { UploadStatus } from '../../matrix/state/upload';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { selectFile } from '../../lib/dom';
import { getAccountData, getStateEvent } from '../../matrix/room';

const EMPTY_PACK: PackContent = {};

type PackEdit = { base: PackContent; content: PackContent };
type OpenForms = { image?: PackEdit & { shortcode: string }; meta?: PackEdit };
type PendingEdits = OpenForms & { draft?: PackEdit; blocked?: keyof OpenForms };

const withoutForm = (pending: PendingEdits, form: keyof OpenForms): PendingEdits => ({
  ...pending,
  [form]: undefined,
  blocked: pending.blocked === form ? undefined : pending.blocked,
});

type SavedPack = { id: string | undefined; content: PackContent };
type AppliedPack = { base: SavedPack; content: PackContent; roomWrites: readonly string[] };

const resolvePack = (event: MatrixEvent | undefined, applied: AppliedPack | undefined) => {
  const saved = { id: event?.getId(), content: event?.getContent<PackContent>() ?? EMPTY_PACK };
  if (
    applied &&
    (saved.id !== applied.base.id ||
      (saved.content !== applied.base.content &&
        (!saved.id || !packContentEqual(saved.content, applied.base.content))))
  ) {
    // An earlier room echo acknowledges only the writes up to that echo.
    const index = applied.roomWrites.findIndex((id) => id === saved.id);
    applied =
      index >= 0 && index < applied.roomWrites.length - 1
        ? { ...applied, base: saved, roomWrites: applied.roomWrites.slice(index + 1) }
        : undefined;
  }
  return { saved, applied, content: applied?.content ?? saved.content };
};

type ImagePackViewProps = {
  /** A room pack, or undefined for the user's personal pack. */
  address: PackAddress | undefined;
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
  const room = address ? (client.getRoom(address.roomId) ?? undefined) : undefined;
  const canEdit =
    !address ||
    !!room
      ?.getLiveTimeline()
      .getState(EventTimeline.FORWARDS)
      ?.maySendStateEvent(StateEvent.PoniesRoomEmotes, client.getSafeUserId());
  useAccountData(AccountDataEvent.PoniesUserEmotes);
  useStateEvents(room, StateEvent.PoniesRoomEmotes);
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  const alive = useAlive();
  const [{ draft, image: imageForm, meta: metaForm, blocked }, setPending] = useState<PendingEdits>(
    {}
  );
  const [removed, setRemoved] = useState<ReadonlyMap<string, PackImage>>(() => new Map());
  // An applied pack shows until sync brings the saved one back, so the view never reverts.
  const [applied, setApplied] = useState<AppliedPack>();
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string>();

  const appliedRef = useLatestRef(applied);
  // The subscriptions prompt a render; Apply and upload completion read the SDK directly.
  const readLatest = () => {
    const latestRoom = address && client.getRoom(address.roomId);
    const event = address
      ? latestRoom && getStateEvent(latestRoom, StateEvent.PoniesRoomEmotes, address.stateKey)
      : getAccountData(client, AccountDataEvent.PoniesUserEmotes);
    return resolvePack(event ?? undefined, appliedRef.current);
  };
  const snapshot = readLatest();
  // Stop tracking acknowledged writes, and do not revive them after unrelated state wins.
  if (snapshot.applied !== applied) setApplied(snapshot.applied);
  const base = snapshot.content;
  const conflicts = (latest: PackContent) => {
    if (draft && !packContentEqual(draft.base, latest)) return true;
    const images = (draft?.content ?? latest).images;
    for (const [shortcode, image] of removed) {
      if (!images || !Object.hasOwn(images, shortcode)) continue;
      const occupant = images[shortcode];
      if (!occupant || !packContentEqual(occupant, image)) return true;
    }
    return false;
  };
  const stale = conflicts(base);
  const formConflict =
    blocked !== undefined ||
    [imageForm, metaForm].some((form) => form && draft && !packContentEqual(form.base, draft.base));
  const current = draft?.content ?? imageForm?.content ?? metaForm?.content ?? base;
  const editingRow = imageForm?.shortcode;
  const openingImage =
    editingRow === undefined ? undefined : imageForm?.content.images?.[editingRow];
  const images = Object.entries(current.images ?? {});
  // The editor keeps its row and opening fields even if an independent draft lost that shortcode.
  if (editingRow !== undefined && openingImage && !Object.hasOwn(current.images ?? {}, editingRow))
    images.push([editingRow, openingImage]);
  const changed = draft !== undefined || removed.size > 0 || blocked !== undefined;
  const meta = current.pack ?? {};
  // An unnamed personal pack is the Personal Pack, as the emoji board calls it.
  const packName =
    new PackMetaReader(meta).name ??
    (address ? t('sharedUi.packMeta.unknown') : t('sharedUi.emojiBoard.personalPack'));
  // Like the board's rail: the pack's avatar, else its first image.
  const avatarMxc = meta.avatar_url ?? images.find(([, image]) => image.url)?.[1].url;

  // Forms keep their opening fields separate from the draft of saved edits.
  const opening = {
    base: draft?.base ?? imageForm?.base ?? metaForm?.base ?? base,
    content: current,
  };
  const openForm = (form: OpenForms) => setPending((previous) => ({ ...previous, ...form }));
  const cancelForm = (form: keyof OpenForms) =>
    setPending((previous) => withoutForm(previous, form));

  const edit = (
    change: (pack: PackContent) => PackContent,
    from = base,
    beforeDeletion?: PackContent
  ) =>
    setPending((previous) => {
      const snapshot = previous.draft?.base ?? from;
      const draftBase = beforeDeletion && isDeletedPack(snapshot) ? beforeDeletion : snapshot;
      return {
        ...previous,
        draft: { base: draftBase, content: change(previous.draft?.content ?? draftBase) },
      };
    });

  const saveForm = (
    form: keyof OpenForms,
    change: (pack: PackContent) => PackContent | undefined
  ) =>
    setPending((previous) => {
      const open = previous[form];
      if (!open) return previous;
      const { draft: pending } = previous;
      const content =
        pending && !packContentEqual(pending.base, open.base)
          ? undefined
          : change(pending?.content ?? open.content);
      if (!content) return { ...previous, blocked: form };
      return { ...withoutForm(previous, form), draft: { base: open.base, content } };
    });

  const reset = () => {
    setPending({});
    setRemoved(new Map());
  };

  const setPackUsage = (option: UsageOption) =>
    edit((pack) => ({ ...pack, pack: { ...pack.pack, usage: optionToUsage(option) } }));

  const markRemoved = (shortcode: string, image?: PackImage) =>
    setRemoved((previous) => {
      const next = new Map(previous);
      if (image) next.set(shortcode, image);
      else next.delete(shortcode);
      return next;
    });

  const isTaken = (shortcode: string) =>
    Object.prototype.hasOwnProperty.call(current.images ?? {}, shortcode);

  const handleUpload = async () => {
    const start = readLatest().content;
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
      const latest = readLatest().content;
      // Keep the upload as a stale edit rather than recreating a deleted room pack.
      const beforeDeletion =
        address && !isDeletedPack(start) && isDeletedPack(latest) ? start : undefined;
      edit((pack) => addPackImages(pack, entries), latest, beforeDeletion);
    } catch {
      if (alive()) setError(t('sharedUi.imagePackContent.uploadFailed'));
    } finally {
      if (alive()) setUploading(false);
    }
  };

  const handleApply = async () => {
    if (!changed) return;
    const latest = readLatest();
    if (formConflict || conflicts(latest.content)) {
      refresh();
      return;
    }
    const content = removePackImages(draft?.content ?? latest.content, removed.keys());
    if (!draft && content === latest.content) {
      reset();
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const roomWrites = [...(latest.applied?.roomWrites ?? [])];
      if (address) {
        const { event_id } = await client.sendStateEvent(
          address.roomId,
          StateEvent.PoniesRoomEmotes as never,
          content as never,
          address.stateKey
        );
        roomWrites.push(event_id);
      } else {
        await client.setAccountData(AccountDataEvent.PoniesUserEmotes as never, content as never);
      }
      if (!alive()) return;
      setApplied({ base: latest.saved, content, roomWrites });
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
                    <Text size="T300" role={stale || formConflict ? 'alert' : undefined}>
                      {stale
                        ? t('sharedUi.imagePackContent.staleDraft')
                        : formConflict
                          ? t('sharedUi.imagePackContent.staleForm')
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
                      disabled={saving || stale || formConflict}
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
                {metaForm ? (
                  <PackMetaEditor
                    meta={metaForm.content.pack ?? {}}
                    onCancel={() => cancelForm('meta')}
                    onSave={(changes) => saveForm('meta', (pack) => changePackMeta(pack, changes))}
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
                      <KitButton type="button" onClick={() => openForm({ meta: opening })}>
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
                    image={shortcode === editingRow ? (openingImage ?? image) : image}
                    canEdit={canEdit}
                    removed={removed.has(shortcode)}
                    editing={editingRow === shortcode}
                    isTaken={isTaken}
                    onEdit={() => openForm({ image: { ...opening, shortcode } })}
                    onCancelEdit={() => cancelForm('image')}
                    onSave={(changes) =>
                      saveForm('image', (pack) => changePackImage(pack, shortcode, changes))
                    }
                    onRemove={() => markRemoved(shortcode, image)}
                    onUndo={() => markRemoved(shortcode)}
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
