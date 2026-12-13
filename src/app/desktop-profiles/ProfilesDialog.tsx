import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, Icon, Icons, Input, Text, Tooltip } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  DESKTOP_PROFILE_PRESETS,
  type DesktopBridge,
  type DesktopProfilesBridge,
  type DesktopProfileSave,
} from '../lib/desktopBridge';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import { InsetField, SheetFooter, SheetRow, SheetTitleBar } from '../ui/DialogChrome.css';
import { ownDirectionLine, TooltipProvider } from '../ui/directional';
import { Modal500 } from '../ui/Modal500';
import * as css from './ProfilesDialog.css';
import { type ProfileRow, useDesktopProfiles } from './useDesktopProfiles';

const PREFIX = 'featureUi.desktopProfiles' as const;
type Draft = Partial<DesktopProfileSave> & { previewDataUrl?: string };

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
  const nameId = useId();
  const swatchesId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const confirmPanel = useRef<HTMLDivElement>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const closeInline = () => {
    setDraft(undefined);
    setConfirm(undefined);
    clearError();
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
    if (editorOpen) {
      nameInput.current?.scrollIntoView?.({ block: 'nearest' });
      nameInput.current?.focus({ preventScroll: true });
    } else if (removedId) {
      confirmPanel.current?.scrollIntoView?.({ block: 'nearest' });
      confirmCancel.current?.focus({ preventScroll: true });
    }
  }, [editorOpen, draft?.id, removedId]);

  return (
    <Modal500
      fitContent
      opener={opener}
      requestClose={onClose}
      closeDisabled={busy}
      className={css.Dialog}
    >
      <Box className={SheetTitleBar} alignItems="Center" justifyContent="SpaceBetween">
        <Text as="h2" size="H5" data-dialog-title className={css.Title}>
          {t(`${PREFIX}.title`)}
        </Text>
        <DialogCloseButton label={t(`${PREFIX}.close`)} onClick={onClose} disabled={busy} />
      </Box>
      <SheetScrollArea>
        <div className={css.Content}>
          <Text size="T300" priority="300" className={css.Description}>
            {t(`${PREFIX}.description`)}
          </Text>
          {list && (
            <ul className={css.ProfileList} role="list">
              {list.profiles.map((row) => (
                <li className={`${SheetRow} ${css.Row}`} key={row.id}>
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
                      <Button
                        className={css.RowAction}
                        size="300"
                        fill="None"
                        disabled={busy}
                        onClick={() => void run(() => profiles.open(row.id))}
                      >
                        {t(`${PREFIX}.open`)}
                      </Button>
                    )}
                    <Button
                      className={css.RowAction}
                      size="300"
                      variant="Secondary"
                      fill="None"
                      disabled={busy}
                      onClick={() => startEditing(row)}
                    >
                      {t(`${PREFIX}.edit`)}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {draft && list && (
            <form
              className={css.Panel}
              onSubmit={(event) => {
                event.preventDefault();
                if (!name.trim()) return;
                const { id, icon } = draft;
                const input: DesktopProfileSave =
                  id === undefined
                    ? { name, icon, openOnLaunch }
                    : { id, name: draft.name, icon, openOnLaunch: draft.openOnLaunch };
                void run(
                  () => profiles.save(input),
                  () => {
                    closeInline();
                    void refresh();
                  }
                );
              }}
            >
              <Text as="label" htmlFor={nameId} size="B400">
                {t(`${PREFIX}.name`)}
              </Text>
              <Input
                ref={nameInput}
                className={InsetField}
                id={nameId}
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
                {DESKTOP_PROFILE_PRESETS.map((preset) => {
                  const label = t(`${PREFIX}.presets.${preset}`);
                  return (
                    <TooltipProvider
                      key={preset}
                      position="Bottom"
                      tooltip={<Tooltip>{label}</Tooltip>}
                    >
                      {(ref) => (
                        <label className={css.Swatch}>
                          <input
                            ref={ref}
                            className={css.Radio}
                            type="radio"
                            name={swatchesId}
                            aria-label={label}
                            checked={selectedPreset === preset}
                            disabled={busy}
                            onChange={() => setDraft({ ...draft, icon: { preset } })}
                          />
                          <img className={css.Icon} src={list.presets[preset]} alt="" />
                        </label>
                      )}
                    </TooltipProvider>
                  );
                })}
              </div>
              <div className={css.Actions}>
                {!selectedPreset && previewDataUrl && (
                  <img className={css.Icon} src={previewDataUrl} alt="" />
                )}
                <Button
                  className={css.Control}
                  type="button"
                  size="300"
                  variant="Secondary"
                  fill="Soft"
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
                </Button>
              </div>
              {draft.id !== 'default' && (
                <Text as="label" className={css.Actions} size="T300">
                  <input
                    type="checkbox"
                    checked={openOnLaunch}
                    disabled={busy}
                    onChange={(event) =>
                      setDraft({ ...draft, openOnLaunch: event.currentTarget.checked })
                    }
                  />
                  {t(`${PREFIX}.openOnLaunch`)}
                </Text>
              )}
              <div className={css.Actions}>
                {draft.id && draft.id !== 'default' && draft.id !== profiles.currentId && (
                  <Button
                    className={css.Control}
                    type="button"
                    size="300"
                    variant="Critical"
                    fill="Soft"
                    disabled={busy}
                    onClick={() => {
                      closeInline();
                      setConfirm(draft.id);
                    }}
                  >
                    {t(`${PREFIX}.delete`)}
                  </Button>
                )}
                <Button
                  className={css.Control}
                  type="button"
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  disabled={busy}
                  onClick={closeInline}
                >
                  {t(`${PREFIX}.cancel`)}
                </Button>
                <Button
                  className={css.Control}
                  type="submit"
                  variant="Primary"
                  size="300"
                  disabled={busy || !name.trim()}
                >
                  {t(`${PREFIX}.save`)}
                </Button>
              </div>
            </form>
          )}
          {removed && (
            <div className={css.Panel} ref={confirmPanel}>
              <Text size="T300">{t(`${PREFIX}.confirmDelete`, { name: removed.name })}</Text>
              <div className={css.Actions}>
                <Button
                  className={css.Control}
                  ref={confirmCancel}
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  disabled={busy}
                  onClick={closeInline}
                >
                  {t(`${PREFIX}.cancel`)}
                </Button>
                <Button
                  className={css.Control}
                  size="300"
                  variant="Critical"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => profiles.remove(removed.id),
                      () => {
                        closeInline();
                        void refresh();
                      }
                    )
                  }
                >
                  {t(`${PREFIX}.delete`)}
                </Button>
              </div>
            </div>
          )}
          {error && (
            <Text role="alert" size="T300">
              {t(
                `${PREFIX}.${error === 'PROFILE_RUNNING' ? 'running' : error === 'INVALID_IMAGE' ? 'invalidImage' : 'error'}`
              )}
            </Text>
          )}
        </div>
      </SheetScrollArea>
      <div className={`${SheetFooter} ${css.Footer}`}>
        <Button
          className={css.Control}
          size="300"
          variant={draft ? 'Secondary' : 'Primary'}
          fill="Soft"
          before={<Icon size="100" src={Icons.Plus} aria-hidden />}
          disabled={!list || busy}
          onClick={() => startEditing()}
        >
          {t(`${PREFIX}.create`)}
        </Button>
      </div>
    </Modal500>
  );
}
