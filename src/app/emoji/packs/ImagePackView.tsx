import { CSSProperties, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Spinner, Text, color, config } from 'folds';
import { EventTimeline, Method, type MatrixEvent } from 'matrix-js-sdk';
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
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { readImagePackUpload } from './imagePackUpload';
import {
  addPackImages,
  changePackImage,
  changePackMeta,
  optionToUsage,
  packMetaFields,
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
type OpenForms = {
  image?: { shortcode: string; occupant: PackImage };
  meta?: { fields: ReturnType<typeof packMetaFields>; liveRoom: boolean };
};
type PendingEdits = OpenForms & { draft?: PackEdit };
type Operation = 'apply' | 'images' | 'avatar';

const formConflict = ({ image, meta }: OpenForms, pack: PackContent): boolean => {
  if (image && !arePlainValuesEqual(image.occupant, ownImage(pack, image.shortcode))) return true;
  return (
    !!meta &&
    ((meta.liveRoom && isDeletedPack(pack)) ||
      !arePlainValuesEqual(meta.fields, packMetaFields(pack)))
  );
};

const ownImage = (pack: PackContent, shortcode: string): PackImage | undefined =>
  pack.images && Object.hasOwn(pack.images, shortcode) ? pack.images[shortcode] : undefined;

type SubmittedPack = { before?: MatrixEvent; content: PackContent; eventId?: string };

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
  const [{ draft, image: imageForm, meta: metaForm }, setPending] = useState<PendingEdits>({});
  const [removed, setRemoved] = useState<ReadonlyMap<string, PackImage>>(() => new Map());
  const [submitted, setSubmitted] = useState<SubmittedPack>();
  const [operation, setOperation] = useState<Operation>();
  const active = useRef<{ kind: Operation }>(undefined);
  const saving = operation === 'apply';
  const isSaving = () => saving || active.current?.kind === 'apply';
  const uploading = operation === 'images';
  const [error, setError] = useState<string>();

  const release = (token: NonNullable<typeof active.current>) => {
    if (active.current !== token) return;
    active.current = undefined;
    if (alive()) setOperation(undefined);
  };
  const abandonAvatar = () => {
    if (active.current?.kind === 'avatar') release(active.current);
  };
  const runExclusive = async (
    kind: Operation,
    work: (isCurrent: () => boolean) => Promise<void>
  ) => {
    // Claim before the picker or write starts, without waiting for the disabled controls to paint.
    if (active.current || operation) return;
    const token = { kind };
    active.current = token;
    setOperation(kind);
    try {
      await work(() => active.current === token && alive());
    } finally {
      release(token);
    }
  };

  const submittedRef = useLatestRef(submitted);
  // The subscriptions prompt a render; Apply and upload completion read the SDK directly.
  const readLatest = () => {
    const latestRoom = address && (client.getRoom(address.roomId) ?? undefined);
    const event = address
      ? latestRoom && getStateEvent(latestRoom, StateEvent.PoniesRoomEmotes, address.stateKey)
      : getAccountData(client, AccountDataEvent.PoniesUserEmotes);
    const saved = event?.getContent<PackContent>() ?? EMPTY_PACK;
    const write = submittedRef.current;
    const matched =
      write &&
      (address
        ? !!write.eventId && write.eventId === event?.getId()
        : arePlainValuesEqual(write.content, saved));
    const waiting = matched ? undefined : write;
    return { event, saved, waiting, content: waiting?.content ?? saved };
  };
  const snapshot = readLatest();
  if (submitted && !snapshot.waiting) setSubmitted(undefined);
  // An unrelated event can be queued before the PUT or replace its echo entirely.
  const candidate =
    snapshot.waiting && snapshot.waiting.before !== snapshot.event ? snapshot.event : undefined;
  const readCurrent = useEffectEvent(readLatest);
  useEffect(() => {
    if (!candidate || !submitted) return undefined;
    let discarded = false;
    const confirm = async () => {
      try {
        // The SDK's getAccountDataFromServer can serve the sync cache.
        const fresh = address
          ? await client.getStateEvent(
              address.roomId,
              StateEvent.PoniesRoomEmotes,
              address.stateKey
            )
          : await client.http.authedRequest<PackContent>(
              Method.Get,
              `/user/${encodeURIComponent(client.getSafeUserId())}/account_data/${AccountDataEvent.PoniesUserEmotes}`
            );
        if (discarded) return;
        const latest = readCurrent();
        if (
          latest.waiting === submitted &&
          latest.event === candidate &&
          arePlainValuesEqual(fresh, latest.saved)
        )
          setSubmitted(undefined);
      } catch {
        // Keep the accepted payload and let the user wait for sync or explicitly Reset.
      }
    };
    void confirm();
    return () => {
      discarded = true;
    };
  }, [address, candidate, client, submitted]);
  const base = snapshot.content;
  const conflicts = (latest: PackContent) => {
    if (draft && !arePlainValuesEqual(draft.base, latest)) return true;
    const images = (draft?.content ?? latest).images;
    for (const [shortcode, image] of removed) {
      if (!images || !Object.hasOwn(images, shortcode)) continue;
      const occupant = images[shortcode];
      if (!occupant || !arePlainValuesEqual(occupant, image)) return true;
    }
    return false;
  };
  const stale = conflicts(base);
  const waiting = !!snapshot.waiting;
  const current = draft?.content ?? base;
  const openForms = { image: imageForm, meta: metaForm };
  const editorStale = formConflict(openForms, current);
  const images = Object.entries(current.images ?? {});
  const rows =
    imageForm && !ownImage(current, imageForm.shortcode)
      ? [...images, [imageForm.shortcode, imageForm.occupant] as const]
      : images;
  const changed = draft !== undefined || removed.size > 0;
  const meta = current.pack ?? {};
  // An unnamed personal pack is the Personal Pack, as the emoji board calls it.
  const packName =
    new PackMetaReader(meta).name ??
    (address ? t('sharedUi.packMeta.unknown') : t('sharedUi.emojiBoard.personalPack'));
  // Like the board's rail: the pack's avatar, else its first image.
  const avatarMxc = meta.avatar_url ?? images.find(([, image]) => image.url)?.[1].url;

  const openForm = (form: OpenForms) => {
    if (!isSaving()) setPending((previous) => ({ ...previous, ...form }));
  };
  const cancelForm = (form: keyof OpenForms) => {
    if (isSaving()) return;
    if (form === 'meta') abandonAvatar();
    openForm({ [form]: undefined });
  };

  const edit = (
    change: (pack: PackContent) => PackContent,
    from = base,
    beforeDeletion?: PackContent
  ) => {
    if (isSaving()) return;
    setPending((previous) => {
      const snapshot = previous.draft?.base ?? from;
      const draftBase = beforeDeletion && isDeletedPack(snapshot) ? beforeDeletion : snapshot;
      return {
        ...previous,
        draft: { base: draftBase, content: change(previous.draft?.content ?? draftBase) },
      };
    });
  };

  const saveForm = (
    form: keyof OpenForms,
    change: (pack: PackContent) => PackContent | undefined
  ) => {
    if (
      isSaving() ||
      (form === 'meta' && (active.current?.kind === 'avatar' || operation === 'avatar'))
    )
      return;
    const latest = readLatest().content;
    refresh();
    setPending((previous) => {
      const pending = previous.draft;
      const currentPack = pending?.content ?? latest;
      if (!previous[form] || formConflict({ [form]: previous[form] }, currentPack)) return previous;
      const content = change(currentPack);
      return content
        ? { ...previous, [form]: undefined, draft: { base: pending?.base ?? latest, content } }
        : previous;
    });
  };

  const reset = () => {
    if (isSaving()) return;
    if (active.current) release(active.current);
    setSubmitted(undefined);
    setPending({});
    setRemoved(new Map());
  };

  const setPackUsage = (option: UsageOption) =>
    edit((pack) => ({ ...pack, pack: { ...pack.pack, usage: optionToUsage(option) } }));

  const markRemoved = (shortcode: string, image?: PackImage) => {
    if (isSaving()) return;
    setRemoved((previous) => {
      const next = new Map(previous);
      if (image) next.set(shortcode, image);
      else next.delete(shortcode);
      return next;
    });
  };

  const isTaken = (shortcode: string) =>
    Object.prototype.hasOwnProperty.call(current.images ?? {}, shortcode);

  const handleUpload = () =>
    runExclusive('images', async (isCurrent) => {
      setError(undefined);
      try {
        const start = readLatest().content;
        const files = await selectFile('image/*', true);
        if (files.length === 0 || !isCurrent()) return;
        const uploaded = await Promise.all(
          files.map(async (file) => {
            const { content_uri: mxc } = await client.uploadContent(file, {
              name: file.name,
              type: file.type,
            });
            return readImagePackUpload({ file, mxc, status: UploadStatus.Success });
          })
        );
        if (!isCurrent()) return;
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
        if (isCurrent()) setError(t('sharedUi.imagePackContent.uploadFailed'));
      }
    });

  const handleApply = () =>
    runExclusive('apply', async (isCurrent) => {
      if (!changed) return;
      try {
        const latest = readLatest();
        if (
          latest.waiting ||
          conflicts(latest.content) ||
          formConflict(openForms, draft?.content ?? latest.content)
        ) {
          refresh();
          return;
        }
        const content = removePackImages(draft?.content ?? latest.content, removed.keys());
        if (!draft && content === latest.content) {
          setRemoved(new Map());
          return;
        }
        setError(undefined);
        let eventId: string | undefined;
        if (address) {
          const response = await client.sendStateEvent(
            address.roomId,
            StateEvent.PoniesRoomEmotes as never,
            content as never,
            address.stateKey
          );
          eventId = response.event_id;
        } else {
          await client.setAccountData(AccountDataEvent.PoniesUserEmotes as never, content as never);
        }
        if (!isCurrent()) return;
        setSubmitted({ before: latest.event, content, eventId });
        setPending((previous) => ({ ...previous, draft: undefined }));
        setRemoved(new Map());
      } catch {
        if (isCurrent())
          setError(t('sharedUi.imagePackContent.failedToApplyChangesPleaseTryAgain'));
      }
    });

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
          <Box
            as="fieldset"
            disabled={saving}
            direction="Column"
            gap="500"
            style={{ border: 0, padding: 0, margin: 0, minInlineSize: 0 }}
          >
            {(changed || waiting || editorStale) && (
              <div style={PENDING_BAR_STYLE}>
                <Box alignItems="Center" gap="200" wrap="Wrap">
                  <Box grow="Yes">
                    <Text size="T300" role={waiting || stale || editorStale ? 'alert' : undefined}>
                      {waiting
                        ? t('featureUi.settings.storage.waitingForSync')
                        : stale
                          ? t('sharedUi.imagePackContent.staleDraft')
                          : editorStale
                            ? t('sharedUi.imagePackContent.staleForm')
                            : t('sharedUi.imagePackContent.changesSavedApplyWhenReady')}
                    </Text>
                  </Box>
                  <Box gap="200">
                    <KitButton type="button" tone="warning" onClick={reset}>
                      <Text as="span" size="B300">
                        {t('sharedUi.imagePackContent.reset')}
                      </Text>
                    </KitButton>
                    <KitButton
                      fill="Solid"
                      type="button"
                      tone="success"
                      disabled={
                        uploading ||
                        operation === 'avatar' ||
                        !changed ||
                        waiting ||
                        stale ||
                        editorStale
                      }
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
                    meta={metaForm.fields}
                    isSaving={isSaving}
                    avatarUploading={operation === 'avatar'}
                    uploadDisabled={!!operation}
                    runUpload={(work) => runExclusive('avatar', work)}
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
                      <KitButton
                        type="button"
                        onClick={() =>
                          openForm({
                            meta: {
                              fields: packMetaFields(current),
                              liveRoom: !!address && !isDeletedPack(current),
                            },
                          })
                        }
                      >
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
                      disabled={saving || !canEdit}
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
                        disabled={!!operation}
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
                {rows.length === 0 && (
                  <Text size="T300" priority="300">
                    {t('sharedUi.imagePackContent.noImages')}
                  </Text>
                )}
                {rows.map(([shortcode, image]) => (
                  <PackImageRow
                    key={shortcode}
                    shortcode={shortcode}
                    image={imageForm?.shortcode === shortcode ? imageForm.occupant : image}
                    canEdit={canEdit}
                    saving={saving}
                    isSaving={isSaving}
                    removed={removed.has(shortcode)}
                    editing={imageForm?.shortcode === shortcode}
                    isTaken={isTaken}
                    onEdit={() => openForm({ image: { shortcode, occupant: image } })}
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
