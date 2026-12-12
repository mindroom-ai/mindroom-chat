import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { useAttachmentSave } from '../content/attachmentDownload';
import { TextViewer } from './TextViewer';
import * as css from './TextAttachmentViewer.css';

const MODES = ['rendered', 'raw'] as const;
type Mode = (typeof MODES)[number];

export type TextAttachmentSourceProps = {
  name: string;
  text: string;
  source: Parameters<typeof useAttachmentSave>[0];
  requestClose: () => void;
};

type TextAttachmentViewerProps = TextAttachmentSourceProps & {
  langName: string;
  tooLargeToRender: boolean;
  renderedBody: ReactElement;
  renderedAction?: ReactNode;
  renderedScrollable?: boolean;
  renderedContentClassName?: string;
};

export function TextAttachmentViewer({
  name,
  text,
  source,
  requestClose,
  langName,
  tooLargeToRender,
  renderedBody,
  renderedAction,
  renderedScrollable = true,
  renderedContentClassName,
}: TextAttachmentViewerProps) {
  const { t } = useTranslation();
  const [downloadStatus, download] = useAttachmentSave(source, name);
  const pending = downloadStatus === 'loading';
  const failed = downloadStatus === 'error';
  const idBase = useId();
  const panelId = `${idBase}-panel`;
  const tabId = (tab: Mode) => `${idBase}-tab-${tab}`;
  const [mode, setMode] = useState<Mode>(tooLargeToRender ? 'raw' : 'rendered');
  const activeMode = tooLargeToRender ? 'raw' : mode;
  const tabs = useRef<Partial<Record<Mode, HTMLButtonElement | null>>>({});

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, tab: Mode) => {
    let next: Mode;
    switch (event.key) {
      case 'Home':
        next = 'rendered';
        break;
      case 'End':
        next = 'raw';
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        // With two tabs, moving in either direction selects the other one.
        next = tab === 'rendered' ? 'raw' : 'rendered';
        break;
      default:
        return;
    }
    event.preventDefault();
    if (tooLargeToRender) next = 'raw';
    setMode(next);
    tabs.current[next]?.focus();
  };

  const toolbar = (
    <div className={css.Toolbar}>
      <div className={css.StripBar}>
        <div
          role="tablist"
          className={css.Tabs}
          aria-label={t('sharedUi.attachmentViewer.viewMode')}
        >
          {MODES.map((tab) => (
            <button
              key={tab}
              ref={(button) => {
                tabs.current[tab] = button;
              }}
              type="button"
              role="tab"
              id={tabId(tab)}
              className={css.Tab}
              aria-controls={panelId}
              aria-selected={activeMode === tab}
              tabIndex={activeMode === tab ? 0 : -1}
              disabled={tooLargeToRender && tab === 'rendered'}
              onClick={() => setMode(tab)}
              onKeyDown={(event) => onTabKeyDown(event, tab)}
            >
              {t(
                tab === 'rendered'
                  ? 'sharedUi.attachmentViewer.rendered'
                  : 'sharedUi.attachmentViewer.raw'
              )}
            </button>
          ))}
        </div>
        <Chip
          before={<Icon src={failed ? Icons.Warning : Icons.Download} size="50" />}
          aria-busy={pending}
          disabled={pending}
          onClick={() => {
            download().catch(() => undefined);
          }}
          radii="300"
          variant={failed ? 'Critical' : 'Primary'}
        >
          <Text size="B300">
            {t(
              failed
                ? 'sharedUi.attachmentViewer.retryDownload'
                : 'sharedUi.attachmentViewer.download'
            )}
          </Text>
        </Chip>
        {activeMode === 'rendered' && renderedAction}
      </div>
      {tooLargeToRender && (
        <Text as="p" size="T300" className={css.LargeFileBanner}>
          {t('sharedUi.attachmentViewer.tooLargeToRender')}
        </Text>
      )}
    </div>
  );

  return (
    <TextViewer
      name={name}
      text={text}
      langName={langName}
      requestClose={requestClose}
      subheader={toolbar}
      viewportProps={{
        id: panelId,
        role: 'tabpanel',
        'aria-labelledby': tabId(activeMode),
        tabIndex: 0,
      }}
      scrollable={activeMode === 'raw' || renderedScrollable}
      contentClassName={activeMode === 'rendered' ? renderedContentClassName : undefined}
      viewportClassName={css.Panel}
      body={activeMode === 'rendered' ? renderedBody : undefined}
    />
  );
}
