import { useId } from 'react';
import classNames from 'classnames';
import { Box, Checkbox, Text } from 'folds';
import type { InstalledMacApp } from '../lib/desktopBridge';
import { SheetScrollArea } from '../ui/DialogChrome';
import { SheetRow } from '../ui/DialogChrome.css';
import { useDesktopT } from './desktopAccessHelpers';
import { MacAccessButton, MacAccessProgress } from './MacAccessPanel';
import * as css from './desktopAccess.css';

export function LimitsResources({
  busy,
  fullAccess,
  loadingApps,
  appEntries,
  selectedAppIds,
  fileRoots,
  toggleApp,
  addFolder,
  onRemoveFolder,
}: {
  busy: boolean;
  fullAccess: boolean;
  loadingApps: boolean;
  appEntries: InstalledMacApp[];
  selectedAppIds: string[];
  fileRoots: string[];
  toggleApp: (id: string) => void;
  addFolder: () => Promise<void>;
  onRemoveFolder: (path: string) => void;
}) {
  const dt = useDesktopT();
  const appIdPrefix = useId();
  const folderIdPrefix = useId();
  return (
    <>
      <Box direction="Column" gap="100">
        <Text size="T300">
          {dt('featureUi.desktopAccess.limits.installedApps', 'Allowed Mac apps')}
        </Text>
        {fullAccess ? (
          <Text size="T200" priority="300">
            {dt(
              'featureUi.desktopAccess.limits.fullAccessAppsNote',
              'Full Access includes every app on this Mac, except MindRoom and protected macOS apps such as Passwords and Keychain Access.'
            )}
          </Text>
        ) : loadingApps ? (
          <MacAccessProgress>
            {dt('featureUi.desktopAccess.limits.loadingApps', 'Loading installed apps...')}
          </MacAccessProgress>
        ) : appEntries.length === 0 ? (
          <Text size="T200" priority="300">
            {dt('featureUi.desktopAccess.limits.noAppsFound', 'No installed Mac apps found.')}
          </Text>
        ) : (
          <SheetScrollArea className={css.AppList} chainOverscroll>
            {appEntries.map((app, index) => {
              const checkboxId = `${appIdPrefix}-app-${index}`;
              return (
                <label
                  key={app.bundleId}
                  htmlFor={checkboxId}
                  className={classNames(css.ChecklistRow, SheetRow)}
                  data-disabled={busy || undefined}
                >
                  <Checkbox
                    id={checkboxId}
                    variant="Primary"
                    size="200"
                    checked={selectedAppIds.includes(app.bundleId)}
                    aria-label={app.name}
                    aria-describedby={`${checkboxId}-bundle`}
                    readOnly
                    disabled={busy}
                    onClick={() => toggleApp(app.bundleId)}
                  />
                  <span className={css.WrapText}>
                    <Text as="span" size="T300" className={css.Block}>
                      <bdi>{app.name}</bdi>
                    </Text>
                    <Text as="span" size="T200" priority="300" id={`${checkboxId}-bundle`}>
                      <bdi dir="ltr">{app.bundleId}</bdi>
                    </Text>
                  </span>
                </label>
              );
            })}
          </SheetScrollArea>
        )}
      </Box>
      <Box direction="Column" gap="100">
        <Box alignItems="Center" justifyContent="SpaceBetween" gap="200" wrap="Wrap">
          <Text size="T300">
            {dt('featureUi.desktopAccess.limits.foldersLabel', 'Read-only folders')}
          </Text>
          <MacAccessButton size="sm" disabled={busy} onClick={() => void addFolder()}>
            {dt('featureUi.desktopAccess.limits.addFolder', 'Add folder...')}
          </MacAccessButton>
        </Box>
        {fileRoots.length === 0 ? (
          <Text size="T200" priority="300">
            {dt('featureUi.desktopAccess.limits.noFolders', 'No read-only folders added.')}
          </Text>
        ) : (
          fileRoots.map((folder, index) => (
            <div key={folder} className={classNames(css.Row, SheetRow)}>
              <Text
                size="T200"
                id={`${folderIdPrefix}-${index}`}
                className={classNames(css.MonospaceText, css.RowText)}
              >
                <bdi>{folder}</bdi>
              </Text>
              <MacAccessButton
                size="sm"
                fill="None"
                disabled={busy}
                aria-describedby={`${folderIdPrefix}-${index}`}
                onClick={() => onRemoveFolder(folder)}
              >
                {dt('featureUi.desktopAccess.limits.removeFolder', 'Remove')}
              </MacAccessButton>
            </div>
          ))
        )}
      </Box>
    </>
  );
}
