import { useId, useState } from 'react';
import { Box, Button, Input, Text, Tooltip } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  DESKTOP_PROFILE_PRESETS,
  type DesktopBridge,
  type DesktopProfilesBridge,
  type DesktopProfileSave,
} from '../lib/desktopBridge';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import {
  InsetField,
  SheetFooter,
  SheetRow,
  SheetRowActionIdle,
  SheetTitleBar,
} from '../ui/DialogChrome.css';
import { ownDirectionLine, TooltipProvider } from '../ui/directional';
import { Modal500 } from '../ui/Modal500';
import * as css from './ProfilesDialog.css';
import { type ProfileRow, useDesktopProfiles } from './useDesktopProfiles';

const PREFIX = 'featureUi.desktopProfiles' as const;
type Draft = DesktopProfileSave & { previewDataUrl?: string };
const toDraft = (row?: ProfileRow): Draft =>
  row
    ? {
        id: row.id,
        name: row.name,
        openOnLaunch: !!row.openOnLaunch,
        previewDataUrl: row.previewDataUrl,
      }
    : { name: '', openOnLaunch: false, icon: { preset: 'teal' } };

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
  const closeInline = () => {
    setDraft(undefined);
    setConfirm(undefined);
    clearError();
  };
  const startEditing = (row?: ProfileRow) => {
    closeInline();
    setDraft(toDraft(row));
  };
  const selectedPreset = draft?.icon
    ? 'preset' in draft.icon
      ? draft.icon.preset
      : undefined
    : list?.profiles.find((record) => record.id === draft?.id)?.preset;
  const removed = list?.profiles.find(({ id }) => id === confirm);

  return (
    <Modal500 narrow fitContent opener={opener} requestClose={onClose} closeDisabled={busy}>
      <Box className={SheetTitleBar} alignItems="Center" justifyContent="SpaceBetween">
        <Text as="h2" size="H4" data-dialog-title>
          {t(`${PREFIX}.title`)}
        </Text>
        <DialogCloseButton label={t(`${PREFIX}.close`)} onClick={onClose} disabled={busy} />
      </Box>
      <SheetScrollArea>
        <div className={css.Content}>
          <Text size="T300" priority="300">
            {t(`${PREFIX}.description`)}
          </Text>
          {list?.profiles.map((row) => (
            <div className={`${SheetRow} ${css.Row}`} key={row.id}>
              <img className={css.Icon} src={row.previewDataUrl} alt="" />
              <div className={css.Name}>
                <Text size="B300" truncate {...ownDirectionLine}>
                  {row.name}
                </Text>
                {row.id === profiles.currentId && (
                  <Text size="T200" priority="300">
                    {t(`${PREFIX}.current`)}
                  </Text>
                )}
              </div>
              {row.id !== profiles.currentId && (
                <Button
                  className={SheetRowActionIdle}
                  size="300"
                  disabled={busy}
                  onClick={() => void run(() => profiles.open(row.id))}
                >
                  {t(`${PREFIX}.open`)}
                </Button>
              )}
              <Button
                className={SheetRowActionIdle}
                size="300"
                disabled={busy}
                onClick={() => startEditing(row)}
              >
                {t(`${PREFIX}.edit`)}
              </Button>
            </div>
          ))}
          {draft && list && (
            <form
              className={css.Panel}
              onSubmit={(event) => {
                event.preventDefault();
                const { id, name, icon, openOnLaunch } = draft;
                if (!name.trim()) return;
                void run(
                  () => profiles.save({ id, name, icon, openOnLaunch }),
                  () => {
                    closeInline();
                    void refresh();
                  }
                );
              }}
            >
              <Text as="label" htmlFor={nameId} size="B300">
                {t(`${PREFIX}.name`)}
              </Text>
              <Input
                className={InsetField}
                id={nameId}
                dir="auto"
                value={draft.name}
                maxLength={80}
                required
                disabled={busy}
                onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
              />
              <Text id={swatchesId} size="B300">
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
                {!selectedPreset && draft.previewDataUrl && (
                  <img className={css.Icon} src={draft.previewDataUrl} alt="" />
                )}
                <Button
                  type="button"
                  size="300"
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
                    checked={draft.openOnLaunch}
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
                    type="button"
                    size="300"
                    variant="Critical"
                    disabled={busy}
                    onClick={() => {
                      closeInline();
                      setConfirm(draft.id);
                    }}
                  >
                    {t(`${PREFIX}.delete`)}
                  </Button>
                )}
                <Button type="button" size="300" disabled={busy} onClick={closeInline}>
                  {t(`${PREFIX}.cancel`)}
                </Button>
                <Button
                  type="submit"
                  variant="Primary"
                  size="300"
                  disabled={busy || !draft.name.trim()}
                >
                  {t(`${PREFIX}.save`)}
                </Button>
              </div>
            </form>
          )}
          {removed && (
            <div className={css.Panel}>
              <Text size="T300">{t(`${PREFIX}.confirmDelete`, { name: removed.name })}</Text>
              <div className={css.Actions}>
                <Button size="300" disabled={busy} onClick={closeInline}>
                  {t(`${PREFIX}.cancel`)}
                </Button>
                <Button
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
      <div className={SheetFooter}>
        <Button size="300" disabled={!list || busy} onClick={() => startEditing()}>
          {t(`${PREFIX}.create`)}
        </Button>
      </div>
    </Modal500>
  );
}
