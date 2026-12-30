import { CSSProperties, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { useImagePackTranslation } from './useImagePackTranslation';
import { Box, Icon, Icons, Spinner, Text, color, config } from 'folds';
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
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useAlive } from '../../lib/hooks/useAlive';
import { isDeletedPack, PackMetaReader } from '../custom/ImagePack';
import { roomPackKey, type PackAddress, type PackContent, type PackImage } from '../custom/types';
import { UploadStatus } from '../../matrix/state/upload';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { selectFile } from '../../lib/dom';
import { getPackSubmission } from '../custom/packSubmission';

type PackEdit = { base: PackContent; content: PackContent };
type PackLifetime = ReturnType<ReturnType<typeof getPackSubmission>['tombstone']>;
type OpenForms = {
  image?: { shortcode: string; occupant: PackImage };
  meta?: ReturnType<typeof packMetaFields>;
};
type PendingEdits = OpenForms & {
  draft?: PackEdit;
  removed?: ReadonlyMap<string, PackImage>;
  tombstone?: PackLifetime;
};
type Operation = 'apply' | 'images' | 'avatar';
type OperationToken = { kind: Operation; tombstone: PackLifetime };
const editLifetime = (pending: PendingEdits, current: PackLifetime, token?: OperationToken) =>
  pending.draft || pending.image || pending.meta || pending.removed?.size
    ? pending.tombstone
    : token?.kind === 'images'
      ? token.tombstone
      : current;
const NO_REMOVALS: ReadonlyMap<string, PackImage> = new Map();

const formConflict = ({ image, meta }: OpenForms, pack: PackContent): boolean => {
  if (image && !arePlainValuesEqual(image.occupant, ownImage(pack, image.shortcode))) return true;
  return !!meta && !arePlainValuesEqual(meta, packMetaFields(pack));
};

const ownImage = (pack: PackContent, shortcode: string): PackImage | undefined =>
  pack.images && Object.hasOwn(pack.images, shortcode) ? pack.images[shortcode] : undefined;

type ImagePackViewProps = {
  /** A room pack, or undefined for the user's personal pack. */
  address: PackAddress | undefined;
  createIfMissing?: boolean;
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
export function ImagePackView(props: ImagePackViewProps) {
  const { address } = props;
  return <PackEditor key={address && roomPackKey(address)} {...props} />;
}

function PackEditor({ address, createIfMissing, requestClose }: ImagePackViewProps) {
  const client = useMatrixClient();
  const { t, packText } = useImagePackTranslation();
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
  const alive = useAlive();
  const [pending, setPending] = useState<PendingEdits>({});
  const { draft, image: imageForm, meta: metaForm, removed = NO_REMOVALS } = pending;
  const submission = getPackSubmission(client, address);
  useSyncExternalStore(submission.subscribe, submission.version);
  const { content: readLatest, mayEditPreview: mayEdit } = submission;
  const base = readLatest();
  const tombstone = submission.tombstone();
  const active = useRef<OperationToken>(undefined);
  const lifetime = editLifetime(pending, tombstone, active.current);
  const sameLifetime = () => lifetime === submission.tombstone();
  const [placeholder, setPlaceholder] = useState(() =>
    createIfMissing ? { event: submission.event() } : undefined
  );
  if (placeholder && (!isDeletedPack(base) || placeholder.event !== submission.event()))
    setPlaceholder(undefined);
  const deleted = (pack: PackContent) =>
    !!address && isDeletedPack(pack) && (!placeholder || placeholder.event !== submission.event());
  const missing = deleted(base);
  const canEdit = mayEdit() && !missing && sameLifetime();
  const busy = submission.busy();
  const waiting = submission.waiting();
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  const operation = active.current?.kind;
  const saving = operation === 'apply';
  const isSaving = () => active.current?.kind === 'apply';
  const uploading = operation === 'images';
  const staleUpload = uploading && !sameLifetime();
  const [error, setError] = useState<Operation>();
  const release = () => {
    active.current = undefined;
    if (alive()) refresh();
  };
  const abandonAvatar = () => {
    if (active.current?.kind === 'avatar') release();
    setError((previous) => (previous === 'avatar' ? undefined : previous));
  };
  const run = async (
    kind: Operation,
    work: (isCurrent: () => boolean) => Promise<void>,
    { updateError = true } = {}
  ) => {
    if (active.current || isClientDeactivated(client)) return;
    const token = { kind, tombstone };
    active.current = token;
    refresh();
    const current = () => active.current === token && alive() && !isClientDeactivated(client);
    if (updateError) setError(undefined);
    try {
      await work(current);
    } catch {
      if (updateError && current()) setError(kind);
    } finally {
      if (active.current === token) release();
    }
  };

  const changed = draft !== undefined || removed.size > 0;
  const conflicts = (latest: PackContent) => {
    if ((changed && !sameLifetime()) || (draft && !arePlainValuesEqual(draft.base, latest)))
      return true;
    const images = (draft?.content ?? latest).images;
    for (const [shortcode, image] of removed) {
      if (!images || !Object.hasOwn(images, shortcode)) continue;
      const occupant = images[shortcode];
      if (!occupant || !arePlainValuesEqual(occupant, image)) return true;
    }
    return false;
  };
  const stale = staleUpload || conflicts(base);
  const current = draft?.content ?? base;
  const openForms = { image: imageForm, meta: metaForm };
  const editorStale =
    ((missing || !sameLifetime()) && !!(imageForm || metaForm)) || formConflict(openForms, current);
  const conflict = stale ? packText('staleDraft') : editorStale ? packText('staleForm') : undefined;
  const status =
    conflict ?? (busy || waiting ? t('featureUi.settings.storage.waitingForSync') : undefined);
  const images = Object.entries(current.images ?? {});
  const rows =
    imageForm && !ownImage(current, imageForm.shortcode)
      ? [...images, [imageForm.shortcode, imageForm.occupant] as const]
      : images;
  const meta = current.pack ?? {};
  // An unnamed personal pack is the Personal Pack, as the emoji board calls it.
  const packName =
    new PackMetaReader(meta).name ??
    (address ? t('sharedUi.packMeta.unknown') : t('sharedUi.emojiBoard.personalPack'));
  // Like the board's rail: the pack's avatar, else its first image.
  const avatarMxc = meta.avatar_url ?? images.find(([, image]) => image.url)?.[1].url;

  const openForm = (form: OpenForms) => {
    if (!isSaving() && (canEdit || (!form.image && !form.meta)))
      setPending((previous) => ({
        ...previous,
        ...form,
        tombstone: editLifetime(previous, tombstone, active.current),
      }));
  };
  const cancelForm = (form: keyof OpenForms) => {
    if (isSaving()) return;
    if (form === 'meta') abandonAvatar();
    openForm({ [form]: undefined });
  };

  const stage = (
    change: (pack: PackContent) => PackContent | undefined,
    form?: keyof OpenForms,
    upload?: { base: PackContent; tombstone: PackLifetime }
  ) => {
    if (isSaving() || (form === 'meta' && active.current?.kind === 'avatar')) return;
    const latest = readLatest();
    // Preserve an in-flight upload as a stale draft if its room pack was deleted.
    const observed = submission.tombstone();
    const interrupted = upload && upload.tombstone !== observed;
    const from = deleted(latest) || interrupted ? upload?.base : latest;
    setPending((previous) => {
      const target = editLifetime(previous, upload ? upload.tombstone : tombstone, active.current);
      if (
        !from ||
        (upload ? target !== upload.tombstone : !mayEdit() || target !== submission.tombstone())
      )
        return previous;
      const snapshot = previous.draft?.base ?? from;
      const currentPack = previous.draft?.content ?? snapshot;
      if (form && (!previous[form] || formConflict({ [form]: previous[form] }, currentPack)))
        return previous;
      const content = change(currentPack);
      return content
        ? {
            ...previous,
            ...(form && { [form]: undefined }),
            draft: { base: snapshot, content },
            tombstone: target,
          }
        : previous;
    });
  };

  const reset = () => {
    if (isSaving()) return;
    if (active.current) release();
    setPending({});
    setError(undefined);
  };

  const setPackUsage = (option: UsageOption) =>
    stage((pack) => ({ ...pack, pack: { ...pack.pack, usage: optionToUsage(option) } }));

  const markRemoved = (shortcode: string, image?: PackImage) => {
    if (isSaving() || (image && !canEdit)) return;
    setPending((previous) => {
      const next = new Map(previous.removed);
      if (image) next.set(shortcode, image);
      else next.delete(shortcode);
      return {
        ...previous,
        removed: next,
        tombstone: editLifetime(previous, tombstone, active.current),
      };
    });
  };

  const isTaken = (shortcode: string) => Object.hasOwn(current.images ?? {}, shortcode);

  const handleUpload = () =>
    run('images', async (isCurrent) => {
      const start = readLatest();
      if (!canEdit || !mayEdit() || deleted(start)) return;
      if (!sameLifetime()) return;
      const files = await selectFile('image/*', true);
      if (!files.length || !isCurrent()) return;
      const uploaded = await Promise.all(
        files.map(async (file) => {
          const { content_uri: mxc } = await client.uploadContent(file, {
            name: file.name,
            type: file.type,
          });
          return readImagePackUpload({ file, mxc, status: UploadStatus.Success });
        })
      );
      if (isCurrent())
        stage(
          (pack) =>
            addPackImages(
              pack,
              uploaded.flatMap((image) => {
                if (!image) return [];
                const { shortcode, ...content } = image;
                return [{ shortcode, image: content }];
              })
            ),
          undefined,
          { base: start, tombstone }
        );
    });

  const canApply = (latest: PackContent) =>
    mayEdit() &&
    !deleted(latest) &&
    !conflicts(latest) &&
    !formConflict(openForms, draft?.content ?? latest);

  const handleApply = () =>
    run('apply', async (isCurrent) => {
      const latest = readLatest();
      if (!changed || !canApply(latest)) return;
      const content = removePackImages(draft?.content ?? latest, removed.keys());
      if (draft || content !== latest) {
        // Back releases the editor, not the validated write intent.
        const applied = await submission.submit((fresh) => {
          if (!sameLifetime()) return undefined;
          return arePlainValuesEqual(fresh, latest) && !deleted(fresh) ? content : false;
        });
        if (!isCurrent()) return;
        if (!applied) {
          if (canApply(readLatest())) setError('apply');
          return;
        }
      }
      setPending((previous) => ({ ...previous, draft: undefined, removed: undefined }));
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
            {(changed || status) && (
              <div style={PENDING_BAR_STYLE}>
                <Box alignItems="Center" gap="200" wrap="Wrap">
                  <Box grow="Yes">
                    <Text size="T300" role={status && (!error || conflict) ? 'alert' : undefined}>
                      {status ?? packText('changesSavedApplyWhenReady')}
                    </Text>
                  </Box>
                  <Box gap="200">
                    {waiting && (
                      <KitButton
                        type="button"
                        disabled={busy || (!!operation && !staleUpload)}
                        onClick={() =>
                          void (staleUpload
                            ? submission.confirm()
                            : run('apply', submission.confirm, { updateError: false }))
                        }
                      >
                        <Text as="span" size="B300">
                          {t('sharedUi.partUnavailable.retry')}
                        </Text>
                      </KitButton>
                    )}
                    {(changed || imageForm || metaForm || uploading) && (
                      <KitButton type="button" tone="warning" onClick={reset}>
                        <Text as="span" size="B300">
                          {packText('reset')}
                        </Text>
                      </KitButton>
                    )}
                    <KitButton
                      fill="Solid"
                      type="button"
                      tone="success"
                      disabled={!!operation || !changed || busy || !canEdit || stale || editorStale}
                      onClick={() => void handleApply()}
                      before={
                        saving ? <Spinner size="100" variant="Success" fill="Solid" /> : undefined
                      }
                    >
                      <Text as="span" size="B300">
                        {packText('applyChanges')}
                      </Text>
                    </KitButton>
                  </Box>
                </Box>
              </div>
            )}
            {missing && (
              <Text size="T300" role={status || error ? undefined : 'alert'}>
                {t('featureUi.commonSettings.emojisStickers.roomPacks.noPacks')}
              </Text>
            )}
            {error && (!conflict || error !== 'apply') && (
              <Text size="T300" role="alert" style={{ color: color.Critical.Main }}>
                {packText(
                  error === 'apply' ? 'failedToApplyChangesPleaseTryAgain' : 'uploadFailed'
                )}
              </Text>
            )}
            <Box direction="Column" gap="100">
              <Text size="L400" data-settings-heading="">
                {packText('pack')}
              </Text>
              <SequenceCard direction="Column" gap="400" style={CARD_STYLE}>
                {metaForm ? (
                  <PackMetaEditor
                    meta={metaForm}
                    canEdit={canEdit}
                    isSaving={isSaving}
                    avatarUploading={operation === 'avatar'}
                    uploadDisabled={!!operation}
                    runUpload={(work) => run('avatar', work)}
                    abandonUpload={abandonAvatar}
                    onCancel={() => cancelForm('meta')}
                    onSave={(changes) => stage((pack) => changePackMeta(pack, changes), 'meta')}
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
                        onClick={() => openForm({ meta: packMetaFields(current) })}
                      >
                        <Text as="span" size="B300">
                          {t('sharedUi.packMeta.edit')}
                        </Text>
                      </KitButton>
                    )}
                  </Box>
                )}
                <SettingTile
                  title={packText('imagesUsage')}
                  description={packText('selectHowTheImagesAreBeingUsedAsEmojisAsStickersOr')}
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
                    title={packText('uploadImages')}
                    description={packText('selectImagesFromYourStorageToUploadThemInPack')}
                    after={
                      <KitButton
                        type="button"
                        disabled={!!operation}
                        onClick={() => void handleUpload()}
                        before={uploading ? <Spinner size="100" variant="Secondary" /> : undefined}
                      >
                        <Text as="span" size="B300">
                          {packText('select')}
                        </Text>
                      </KitButton>
                    }
                  />
                )}
              </SequenceCard>
            </Box>
            <Box direction="Column" gap="100">
              <Text size="L400" data-settings-heading="">
                {packText('images')}
              </Text>
              <SequenceCard direction="Column" gap="100" style={CARD_STYLE}>
                {rows.length === 0 && (
                  <Text size="T300" priority="300">
                    {packText('noImages')}
                  </Text>
                )}
                {rows.map(([shortcode, image]) => (
                  <PackImageRow
                    key={shortcode}
                    shortcode={shortcode}
                    image={imageForm?.shortcode === shortcode ? imageForm.occupant : image}
                    canEdit={canEdit}
                    isSaving={isSaving}
                    removed={removed.has(shortcode)}
                    editing={imageForm?.shortcode === shortcode}
                    isTaken={isTaken}
                    onEdit={() => openForm({ image: { shortcode, occupant: image } })}
                    onCancelEdit={() => cancelForm('image')}
                    onSave={(changes) =>
                      stage((pack) => changePackImage(pack, shortcode, changes), 'image')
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
