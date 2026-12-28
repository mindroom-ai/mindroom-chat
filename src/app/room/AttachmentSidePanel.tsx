import { IconButton } from '../ui/glass/GlassPrimitives';
import { useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons } from 'folds';
import { AttachmentViewer } from '../messages/viewers/AttachmentViewer';
import type { AttachmentMode } from '../messages/viewers/attachmentDock';
import {
  documentIsRightToLeft,
  ownDirectionLine,
  revealDirectionControls,
} from '../ui/directional';
import { IconTooltip } from '../ui/IconTooltip';
import { PanelHeaderControls } from '../ui/panels/PanelFrame';
import { usePanelPresence } from '../ui/panels/panelPresence';
import * as css from './AttachmentSidePanel.css';
import type { DockedTab } from '../navigation/attachmentTabs';

type Props = {
  tabs: readonly DockedTab[];
  activeTab: DockedTab;
  folded: boolean;
  onSelect: (key: string) => void;
  onCloseTab: (key: string) => void;
  onModeChange: (key: string, mode: AttachmentMode) => void;
  onPopOut: () => void;
  onCloseAll: () => void;
};

export function AttachmentSidePanel({
  tabs,
  activeTab,
  folded,
  onSelect,
  onCloseTab,
  onModeChange,
  onPopOut,
  onCloseAll,
}: Props) {
  const { t } = useTranslation();
  const id = useId();
  const panelId = `${id}-document`;
  const tabId = (tab: DockedTab) => `attachment-tab-${tab.id}`;
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const closing = usePanelPresence()?.phase === 'exit';
  const popOutLabel = t('sharedUi.attachmentViewer.popOut');
  const single = tabs.length === 1;
  const closeLabel = single
    ? t('sharedUi.attachmentViewer.closeTab', {
        name: revealDirectionControls(activeTab.descriptor.name),
      })
    : t('sharedUi.attachmentViewer.closeAll');
  const activeId = activeTab.id;

  useLayoutEffect(() => {
    // Take the focus from a dismissed Dock modal, but do not pull it out of the conversation
    // when a redaction or a panel-width update changes what is on screen.
    if (!folded && !closing && document.activeElement === document.body) {
      buttons.current.get(activeId)?.focus();
    }
  }, [activeId, closing, folded, tabs]);

  const close = (tab: DockedTab, index: number) => {
    const target = tab.id === activeId ? (tabs[index + 1] ?? tabs[index - 1]) : activeTab;
    if (target) buttons.current.get(target.id)?.focus();
    onCloseTab(tab.descriptor.key);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, tab: DockedTab, index: number) => {
    let next: DockedTab | undefined;
    switch (event.key) {
      case 'Home':
        next = tabs[0];
        break;
      case 'End':
        next = tabs.at(-1);
        break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const rtl = documentIsRightToLeft();
        const step = (event.key === 'ArrowRight') !== rtl ? 1 : -1;
        next = tabs[(index + step + tabs.length) % tabs.length];
        break;
      }
      case 'Delete':
      case 'Backspace':
        event.preventDefault();
        close(tab, index);
        return;
      default:
        return;
    }
    event.preventDefault();
    if (!next) return;
    onSelect(next.descriptor.key);
    buttons.current.get(next.id)?.focus();
  };

  return (
    <aside
      className={css.Panel}
      aria-label={t('sharedUi.attachmentViewer.attachments')}
      inert={closing || undefined}
    >
      <div className={css.Header}>
        <div
          className={css.Tabs}
          role="tablist"
          aria-label={t('sharedUi.attachmentViewer.attachments')}
        >
          {tabs.map((tab, index) => {
            const selected = tab.id === activeId;
            const name = revealDirectionControls(tab.descriptor.name);
            return (
              <div
                className={single ? css.SingleTabGroup : css.TabGroup}
                role="presentation"
                key={tab.id}
                onMouseDown={(event) => {
                  // Suppress browser autoscroll without changing left or right clicks.
                  if (event.button === 1) event.preventDefault();
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  close(tab, index);
                }}
              >
                {/* eslint-disable-next-line mindroom/no-raw-button -- Attachment tabs own clipped names and roving focus in the side rail. */}
                <button
                  type="button"
                  className={css.Tab}
                  role="tab"
                  id={tabId(tab)}
                  aria-controls={panelId}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  ref={(node) => {
                    if (node) buttons.current.set(tab.id, node);
                    else buttons.current.delete(tab.id);
                  }}
                  onClick={() => onSelect(tab.descriptor.key)}
                  onKeyDown={(event) => onKeyDown(event, tab, index)}
                  title={name}
                  {...ownDirectionLine}
                >
                  {name}
                </button>
                {!single && (
                  // eslint-disable-next-line mindroom/no-raw-button -- The selected tab's independent close sibling has its own keyboard entry.
                  <button
                    type="button"
                    className={css.CloseTab}
                    tabIndex={selected ? 0 : -1}
                    aria-label={t('sharedUi.attachmentViewer.closeTab', { name })}
                    onClick={() => close(tab, index)}
                  >
                    <Icon src={Icons.Cross} size="100" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <PanelHeaderControls
          onClose={single ? () => close(activeTab, 0) : onCloseAll}
          closeLabel={closeLabel}
        >
          <IconTooltip label={popOutLabel} position="Bottom">
            {(ref) => (
              <IconButton
                ref={ref}
                size="300"
                radii="300"
                variant="Surface"
                fill="None"
                aria-label={popOutLabel}
                onClick={onPopOut}
              >
                <Icon size="200" src={Icons.External} />
              </IconButton>
            )}
          </IconTooltip>
        </PanelHeaderControls>
      </div>
      {!folded && !closing && (
        <div
          id={panelId}
          className={css.Document}
          role="tabpanel"
          aria-labelledby={tabId(activeTab)}
        >
          <AttachmentViewer
            key={activeId}
            descriptor={activeTab.descriptor}
            embedded
            mode={activeTab.mode}
            onModeChange={(mode) => onModeChange(activeTab.descriptor.key, mode)}
            requestClose={onCloseAll}
          />
        </div>
      )}
    </aside>
  );
}
