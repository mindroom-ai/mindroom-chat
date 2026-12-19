import { Checkbox } from '../ui/kit/Checkbox';
import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import classNames from 'classnames';
import { Box, Icon, Icons, Text, Tooltip } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  DESKTOP_PROFILE_PRESETS,
  type DesktopBridge,
  type DesktopProfilesBridge,
  type DesktopProfileSave,
} from '../lib/desktopBridge';
import { setOverlayOpener } from '../lib/overlayFocus';
import { KitButton, type KitButtonProps } from '../ui/kit/Button';
import { ErrorText } from '../ui/kit/Fields.css';
import * as sheetCss from '../ui/kit/FormSheet.css';
import { SheetActions } from '../ui/kit/PropertyList';
import { TextField } from '../ui/kit/TextField';
import { ownDirectionLine, TooltipProvider } from '../ui/directional';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import { SheetFooter, SheetTitleBar } from '../ui/DialogChrome.css';
import { Dialog, Header } from '../ui/glass/GlassPrimitives';
import { ModalLayer } from '../ui/ModalLayer';
import { glassDenseOverBackdrop } from '../ui/styles/Glass.css';
import * as css from './ProfilesDialog.css';
import { type ProfileRow, useDesktopProfiles } from './useDesktopProfiles';

const PREFIX = 'featureUi.desktopProfiles' as const;
type Draft = Partial<DesktopProfileSave> & { previewDataUrl?: string };

const ProfileButton = (props: KitButtonProps) => (
  <KitButton className={css.Control} size="sm" {...props} />
);

function movePresetFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
  const { key, currentTarget } = event;
  if (currentTarget.disabled) return;
  const group = currentTarget.closest('[role="radiogroup"]');
  if (!group) return;
  const radios = group.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  let nextIndex: number;
  if (key === 'Home') nextIndex = 0;
  else if (key === 'End') nextIndex = radios.length - 1;
  else {
    let step: number;
    if (key === 'ArrowDown') step = 1;
    else if (key === 'ArrowUp') step = -1;
    else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const rtl = getComputedStyle(group).direction === 'rtl';
      step = (key === 'ArrowRight') !== rtl ? 1 : -1;
    } else return;
    nextIndex = (index + step + radios.length) % radios.length;
  }

  event.preventDefault();
  const next = radios[nextIndex];
  next?.focus();
  next?.click();
}

export default function ProfilesDialog({
  bridge,
  profiles,
  opener,
  onClose,
}: {
  bridge: DesktopBridge;
  profiles: DesktopProfilesBridge;
  opener?: HTMLElement;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { list, error, busy, run, refresh, clearError } = useDesktopProfiles(bridge, profiles);
  const [draft, setDraft] = useState<Draft>();
  const [confirm, setConfirm] = useState<string>();
  const contentRef = useRef<HTMLDivElement>(null);
  const swatchesId = useId();
  const formId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const confirmPanel = useRef<HTMLDivElement>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const closeInline = () => {
    setDraft(undefined);
    setConfirm(undefined);
    clearError();
  };
  const closeAndRefresh = () => {
    closeInline();
    void refresh();
  };
  const startEditing = (row?: ProfileRow) => {
    closeInline();
    setDraft(row ? { id: row.id } : { icon: { preset: 'teal' } });
  };
  // Unedited fields follow the shared registry; the draft contains only this editor's changes.
  const editing = list?.profiles.find((record) => record.id === draft?.id);
  const name = draft?.name ?? editing?.name ?? '';
  const openOnLaunch = draft?.openOnLaunch ?? editing?.openOnLaunch ?? false;
  const previewDataUrl = draft?.previewDataUrl ?? editing?.previewDataUrl;
  const selectedPreset = draft?.icon
    ? 'preset' in draft.icon
      ? draft.icon.preset
      : undefined
    : editing?.preset;
  const removed = list?.profiles.find(({ id }) => id === confirm);
  const removedId = removed?.id;
  const editorOpen = Boolean(draft && list);

  useLayoutEffect(() => {
    if (opener && contentRef.current) setOverlayOpener(contentRef.current, opener);
  }, [opener]);

  useLayoutEffect(() => {
    if (editorOpen) {
      nameInput.current?.scrollIntoView?.({ block: 'nearest' });
      nameInput.current?.focus({ preventScroll: true });
    } else if (removedId) {
      confirmPanel.current?.scrollIntoView?.({ block: 'nearest' });
      confirmCancel.current?.focus({ preventScroll: true });
    }
  }, [editorOpen, draft?.id, removedId]);

  const title = t(`${PREFIX}.title`);
  // Unlike FormSheet at narrow widths, ModalLayer pauses any underlying Settings focus trap.
  return (
    <ModalLayer
      aria-label={title}
      onClose={onClose}
      busy={busy}
      focus={opener ? { returnFocusOnDeactivate: false } : undefined}
    >
      <Dialog className={classNames(sheetCss.Sheet, css.Sheet, glassDenseOverBackdrop)}>
        <Header size="500" className={classNames(sheetCss.Header, SheetTitleBar)}>
          <Box grow="Yes">
            <Text as="h2" size="H4">
              {title}
            </Text>
          </Box>
          <DialogCloseButton label={t(`${PREFIX}.close`)} onClick={onClose} disabled={busy} />
        </Header>
        <SheetScrollArea>
          <div ref={contentRef} className={classNames(sheetCss.Content, css.Content)}>
            <Text size="T300" priority="300" className={css.Description}>
              {t(`${PREFIX}.description`)}
            </Text>
            {list && (
              <ul className={css.ProfileList}>
                {list.profiles.map((row) => (
                  <li className={css.Row} key={row.id}>
                    <img className={css.Icon} src={row.previewDataUrl} alt="" />
                    <div className={css.Name}>
                      <Text size="B400" truncate title={row.name} {...ownDirectionLine}>
                        {row.name}
                      </Text>
                      {row.id === profiles.currentId && (
                        <Text as="span" size="T200" priority="300" className={css.Current}>
                          <Icon size="50" src={Icons.Check} aria-hidden />
                          {t(`${PREFIX}.current`)}
                        </Text>
                      )}
                    </div>
                    <div className={css.RowActions}>
                      {row.id !== profiles.currentId && (
                        <ProfileButton
                          fill="None"
                          disabled={busy}
                          onClick={() => void run(() => profiles.open(row.id))}
                        >
                          {t(`${PREFIX}.open`)}
                        </ProfileButton>
                      )}
                      <ProfileButton fill="None" disabled={busy} onClick={() => startEditing(row)}>
                        {t(`${PREFIX}.edit`)}
                      </ProfileButton>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {draft && list && (
              <form
                id={formId}
                className={css.Panel}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!name.trim()) return;
                  const { id, icon } = draft;
                  const input: DesktopProfileSave =
                    id === undefined
                      ? { name, icon, openOnLaunch }
                      : { id, name: draft.name, icon, openOnLaunch: draft.openOnLaunch };
                  void run(() => profiles.save(input), closeAndRefresh);
                }}
              >
                <TextField
                  ref={nameInput}
                  label={t(`${PREFIX}.name`)}
                  dir="auto"
                  value={name}
                  maxLength={80}
                  required
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
                />
                <Text id={swatchesId} size="B400">
                  {t(`${PREFIX}.icon`)}
                </Text>
                <div role="radiogroup" aria-labelledby={swatchesId} className={css.Actions}>
                  {DESKTOP_PROFILE_PRESETS.map((preset, index) => {
                    const label = t(`${PREFIX}.presets.${preset}`);
                    return (
                      <TooltipProvider
                        key={preset}
                        position="Bottom"
                        tooltip={<Tooltip>{label}</Tooltip>}
                      >
                        {(ref) => (
                          // eslint-disable-next-line mindroom/no-raw-button -- Profile swatches keep a roving radio tab stop on fixed image frames.
                          <button
                            ref={ref}
                            className={css.Swatch}
                            type="button"
                            role="radio"
                            aria-label={label}
                            aria-checked={selectedPreset === preset}
                            tabIndex={
                              preset === (selectedPreset ?? DESKTOP_PROFILE_PRESETS[0]) ? 0 : -1
                            }
                            disabled={busy}
                            onClick={() => setDraft({ ...draft, icon: { preset } })}
                            onKeyDown={(event) => movePresetFocus(event, index)}
                          >
                            <img className={css.Icon} src={list.presets[preset]} alt="" />
                          </button>
                        )}
                      </TooltipProvider>
                    );
                  })}
                </div>
                <div className={css.Actions}>
                  {!selectedPreset && previewDataUrl && (
                    <img className={css.Icon} src={previewDataUrl} alt="" />
                  )}
                  <ProfileButton
                    disabled={busy}
                    onClick={() =>
                      void run(profiles.chooseImage, (image) => {
                        if (image)
                          setDraft({
                            ...draft,
                            icon: { stageToken: image.stageToken },
                            previewDataUrl: image.previewDataUrl,
                          });
                      })
                    }
                  >
                    {t(`${PREFIX}.chooseImage`)}
                  </ProfileButton>
                </div>
                {draft.id !== 'default' && (
                  <Text as="label" className={css.Actions} size="T300">
                    <Checkbox
                      checked={openOnLaunch}
                      disabled={busy}
                      onChange={() => setDraft({ ...draft, openOnLaunch: !openOnLaunch })}
                    />
                    {t(`${PREFIX}.openOnLaunch`)}
                  </Text>
                )}
              </form>
            )}
            {removed && (
              <div className={css.Panel} ref={confirmPanel}>
                <Text size="T300">{t(`${PREFIX}.confirmDelete`, { name: removed.name })}</Text>
              </div>
            )}
          </div>
        </SheetScrollArea>
        <Box className={SheetFooter} direction="Column" gap="200">
          {error && (
            <Text role="alert" size="T300" className={ErrorText}>
              {t(
                `${PREFIX}.${error === 'PROFILE_RUNNING' ? 'running' : error === 'INVALID_IMAGE' ? 'invalidImage' : 'error'}`
              )}
            </Text>
          )}
          <SheetActions>
            {draft && list ? (
              <>
                {draft.id && draft.id !== 'default' && draft.id !== profiles.currentId && (
                  <ProfileButton
                    tone="critical"
                    disabled={busy}
                    onClick={() => {
                      closeInline();
                      setConfirm(draft.id);
                    }}
                  >
                    {t(`${PREFIX}.delete`)}
                  </ProfileButton>
                )}
                <ProfileButton disabled={busy} onClick={closeInline}>
                  {t(`${PREFIX}.cancel`)}
                </ProfileButton>
                <ProfileButton
                  type="submit"
                  form={formId}
                  tone="primary"
                  disabled={busy || !name.trim()}
                >
                  {t(`${PREFIX}.save`)}
                </ProfileButton>
              </>
            ) : removed ? (
              <>
                <ProfileButton ref={confirmCancel} disabled={busy} onClick={closeInline}>
                  {t(`${PREFIX}.cancel`)}
                </ProfileButton>
                <ProfileButton
                  tone="critical"
                  fill="Solid"
                  disabled={busy}
                  onClick={() => void run(() => profiles.remove(removed.id), closeAndRefresh)}
                >
                  {t(`${PREFIX}.delete`)}
                </ProfileButton>
              </>
            ) : (
              <ProfileButton
                tone="primary"
                fill="Soft"
                before={<Icon size="100" src={Icons.Plus} aria-hidden />}
                disabled={!list || busy}
                onClick={() => startEditing()}
              >
                {t(`${PREFIX}.create`)}
              </ProfileButton>
            )}
          </SheetActions>
        </Box>
      </Dialog>
    </ModalLayer>
  );
}
