import { useCallback, useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Icon, Icons, Spinner, Text } from 'folds';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { Menu, Line } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { MenuEntry, MenuGroup } from '../../ui/MenuEntry';
import { ownDirectionBlock } from '../../ui/directional';
import { ScrollableMenu, ScrollableMenuRows } from '../../ui/ScrollableMenu.css';
import { AttachmentCopyLink, hasAttachmentLink } from '../MessageCopyLinkItem';
import * as css from './ImageViewer.css';

const DOWNLOAD_LABEL_KEY = {
  idle: 'sharedUi.imageViewer.download',
  saving: 'sharedUi.imageViewer.saving',
  failed: 'sharedUi.imageViewer.retryDownload',
} as const;

export type DownloadState = keyof typeof DOWNLOAD_LABEL_KEY;

export type StepDelta = -1 | 1;
export const STEPS = [-1, 1] as const;
export const stepLabel = (delta: StepDelta) =>
  delta < 0 ? 'sharedUi.imageViewer.previous' : 'sharedUi.imageViewer.next';
export const stepIcon = (delta: StepDelta) => (delta < 0 ? Icons.ChevronLeft : Icons.ChevronRight);

type Props = {
  filename: string;
  attachmentOwner?: EventAttachmentOwner;
  zoom: number;
  zoomIn: () => void;
  zoomOut: () => void;
  fit: () => void;
  canZoom: boolean;
  requestClose: () => void;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  dismissMenuRef?: Ref<() => boolean>;
  download?: { state: DownloadState; enabled: boolean; save: () => Promise<void> };
  gallery?: { canStep: (delta: StepDelta) => boolean; step: (delta: StepDelta) => void };
};

export function ImageViewerControls({
  filename,
  attachmentOwner,
  zoom,
  zoomIn,
  zoomOut,
  fit,
  canZoom,
  requestClose,
  menuOpen,
  setMenuOpen,
  dismissMenuRef,
  download,
  gallery,
}: Props) {
  const { t } = useTranslation();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fitRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return undefined;
    // Fit also disappears when a wheel gesture or gallery key resets the zoom.
    return () => {
      if (document.activeElement === button) moreRef.current?.focus({ preventScroll: true });
    };
  }, []);
  const cornerClass = classNames(css.ChromeButton, css.Corner);
  const more = t('composer.moreActions');
  const fitLabel = t('sharedUi.imageViewer.fit');
  const percentage = `${Math.round(zoom * 100)}%`;
  const closeMenu = () => {
    setMenuOpen(false);
    moreRef.current?.focus({ preventScroll: true });
  };
  useImperativeHandle(dismissMenuRef, () => () => {
    if (!menuOpen) return false;
    closeMenu();
    return true;
  });
  useEffect(() => {
    if (!menuOpen) return;
    const firstItem = menuRef.current?.querySelector<HTMLElement>(
      '[role="menuitem"]:not(:disabled)'
    );
    (firstItem ?? moreRef.current)?.focus();
  }, [menuOpen]);

  return (
    <>
      {/* eslint-disable-next-line mindroom/no-raw-button -- Close occupies the dark corner hit zone and takes the overlay's initial focus. */}
      <button
        className={cornerClass}
        data-corner="close"
        type="button"
        aria-label={t('sharedUi.imageViewer.close')}
        onClick={requestClose}
      >
        <Icon size="100" src={Icons.Cross} aria-hidden />
      </button>
      {canZoom && zoom !== 1 && (
        <KitButton
          ref={fitRef}
          className={css.Fit}
          size="sm"
          pill
          title={fitLabel}
          onClick={() => {
            if (menuOpen) closeMenu();
            fit();
          }}
        >
          <span className={css.FitLabel}>{fitLabel}</span>
        </KitButton>
      )}
      {download && (
        // eslint-disable-next-line mindroom/no-raw-button -- Download keeps the same dark corner target while pending or disabled.
        <button
          className={cornerClass}
          data-corner="download"
          data-error={download.state === 'failed' || undefined}
          type="button"
          aria-label={t(DOWNLOAD_LABEL_KEY[download.state])}
          title={t(DOWNLOAD_LABEL_KEY[download.state])}
          disabled={!download.enabled || download.state === 'saving'}
          onClick={() => {
            if (menuOpen) closeMenu();
            void download.save();
          }}
        >
          {download.state === 'saving' ? (
            <Spinner size="50" variant="Secondary" />
          ) : (
            <Icon
              size="100"
              src={download.state === 'failed' ? Icons.Warning : Icons.Download}
              aria-hidden
            />
          )}
        </button>
      )}
      {/* eslint-disable-next-line mindroom/no-raw-button -- The dark More corner receives focus back when the viewer menu closes. */}
      <button
        className={cornerClass}
        data-corner="more"
        type="button"
        aria-label={more}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        ref={moreRef}
        onClick={() => setMenuOpen(!menuOpen)}
      >
        <Icon size="100" src={Icons.HorizontalDots} aria-hidden />
      </button>
      {menuOpen && (
        <>
          <div aria-hidden className={css.MenuShield} onClick={closeMenu} />
          <Menu
            className={classNames(ScrollableMenu, css.ActionsMenu)}
            ref={menuRef}
            aria-label={more}
          >
            <div className={ScrollableMenuRows}>
              <Text as="div" size="T300" className={css.Filename} {...ownDirectionBlock}>
                {filename}
              </Text>
              <Line />
              <MenuGroup>
                {phone &&
                  gallery &&
                  STEPS.map((delta) => (
                    <MenuEntry
                      key={delta}
                      label={t(stepLabel(delta))}
                      icon={stepIcon(delta)}
                      directional
                      aria-disabled={!gallery.canStep(delta)}
                      onSelect={() => {
                        if (!gallery.canStep(delta)) return;
                        gallery.step(delta);
                        closeMenu();
                      }}
                    />
                  ))}
                {(
                  [
                    ['sharedUi.imageViewer.zoomIn', Icons.Plus, zoomIn],
                    ['sharedUi.imageViewer.zoomOut', Icons.Minus, zoomOut],
                  ] as const
                ).map(([label, icon, onSelect]) => (
                  <MenuEntry
                    key={label}
                    label={t(label)}
                    icon={icon}
                    disabled={!canZoom}
                    onSelect={onSelect}
                  />
                ))}
                <MenuEntry
                  label={fitLabel}
                  aria-label={`${fitLabel} (${percentage})`}
                  after={
                    <Text as="span" size="T200">
                      {percentage}
                    </Text>
                  }
                  disabled={!canZoom}
                  onSelect={fit}
                />
                {hasAttachmentLink(attachmentOwner) && (
                  <AttachmentCopyLink owner={attachmentOwner} onClose={closeMenu} />
                )}
              </MenuGroup>
            </div>
          </Menu>
        </>
      )}
    </>
  );
}
