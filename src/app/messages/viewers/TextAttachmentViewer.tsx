import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner, Text } from 'folds';
import { AttachmentDownloadChip } from './AttachmentDownloadChip';
import type { AttachmentSource } from '../content/attachmentDownload';
import { TextViewer } from './TextViewer';
import { AttachmentModeContext, type AttachmentMode as Mode } from './attachmentDock';
import * as css from './TextAttachmentViewer.css';

const MODES = ['rendered', 'raw'] as const;

export type TextAttachmentSourceProps = {
  name: string;
  text: string;
  source: AttachmentSource;
  requestClose: () => void;
  embedded?: boolean;
  headerActions?: ReactNode;
  mode?: Mode;
  onModeChange?: (mode: Mode) => void;
};

type TextAttachmentViewerProps = Omit<TextAttachmentSourceProps, 'text'> & {
  text?: string;
  readText?: () => Promise<string>;
  langName: string;
  tooLargeToRender?: boolean;
  fallbackMessage?: string;
  renderedBody: ReactElement;
  renderedAction?: ReactNode;
  renderedScrollable?: boolean;
  renderedContentClassName?: string;
};

export function TextAttachmentViewer({
  name,
  text,
  readText,
  source,
  requestClose,
  embedded,
  headerActions,
  mode,
  onModeChange,
  langName,
  tooLargeToRender,
  fallbackMessage,
  renderedBody,
  renderedAction,
  renderedScrollable = true,
  renderedContentClassName,
}: TextAttachmentViewerProps) {
  const { t } = useTranslation();
  const idBase = useId();
  const panelId = `${idBase}-panel`;
  const tabId = (tab: Mode) => `${idBase}-tab-${tab}`;
  const [localMode, setLocalMode] = useState<Mode>('rendered');
  const rawOnly = tooLargeToRender || fallbackMessage !== undefined;
  const rawUnavailable = text === undefined && !readText;
  const activeMode = rawOnly ? 'raw' : rawUnavailable ? 'rendered' : (mode ?? localMode);
  const unavailableMode = rawOnly ? 'rendered' : rawUnavailable ? 'raw' : undefined;
  const [rawText, setRawText] = useState<string | false>();
  const readRaw = activeMode === 'raw' ? readText : undefined;
  useEffect(() => {
    setRawText(undefined);
    if (!readRaw) return undefined;
    let active = true;
    void readRaw().then(
      (value) => {
        if (active) setRawText(value);
      },
      () => {
        if (active) setRawText(false);
      }
    );
    return () => {
      active = false;
    };
  }, [readRaw]);
  const rawStatus =
    rawText === false ? (
      <Text role="alert" className={css.LargeFileBanner}>
        {t('sharedUi.fileContent.loadFailed')}
      </Text>
    ) : (
      <div className={css.LargeFileBanner} aria-busy="true">
        <Spinner size="200" variant="Secondary" />
      </div>
    );
  const limitLabel = rawUnavailable ? t('sharedUi.attachmentViewer.previewByteLimit') : undefined;
  const setMode = (next: Mode) => {
    setLocalMode(next);
    onModeChange?.(next);
  };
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
    if (next === unavailableMode) next = activeMode;
    setMode(next);
    tabs.current[next]?.focus();
  };

  const modeControls = (
    <>
      <div role="tablist" className={css.Tabs} aria-label={t('sharedUi.attachmentViewer.viewMode')}>
        {MODES.map((tab) => (
          // eslint-disable-next-line mindroom/no-raw-button -- Rendered and raw modes form a roving tab set with unavailable modes.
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
            disabled={tab === unavailableMode}
            aria-description={tab === 'raw' ? limitLabel : undefined}
            title={tab === 'raw' ? limitLabel : undefined}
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
      {activeMode === 'rendered' && renderedAction}
    </>
  );

  return (
    <AttachmentModeContext value={activeMode}>
      <TextViewer
        name={name}
        text={text ?? (readRaw && typeof rawText === 'string' ? rawText : undefined)}
        readText={readText}
        langName={langName}
        requestClose={requestClose}
        embedded={embedded}
        headerActions={
          <>
            <AttachmentDownloadChip source={source} name={name} iconOnly />
            {headerActions}
          </>
        }
        embeddedControls={embedded ? modeControls : undefined}
        subheader={
          <>
            {!embedded && <div className={css.ModeBar}>{modeControls}</div>}
            {rawOnly && (
              <Text as="p" size="T300" className={css.LargeFileBanner}>
                {fallbackMessage ?? t('sharedUi.attachmentViewer.tooLargeToRender')}
              </Text>
            )}
          </>
        }
        viewportProps={{
          id: panelId,
          role: 'tabpanel',
          'aria-labelledby': tabId(activeMode),
          tabIndex: 0,
        }}
        scrollable={activeMode === 'raw' || renderedScrollable}
        contentClassName={activeMode === 'rendered' ? renderedContentClassName : undefined}
        viewportClassName={css.Panel}
        body={
          activeMode === 'rendered'
            ? renderedBody
            : readRaw && typeof rawText !== 'string'
              ? rawStatus
              : undefined
        }
      />
    </AttachmentModeContext>
  );
}
