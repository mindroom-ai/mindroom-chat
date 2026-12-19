import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Spinner, Text } from 'folds';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { revealDirectionControls } from '../../ui/directional';
import { Header } from '../../ui/glass/GlassPrimitives';
import { AttachmentDownloadChip } from './AttachmentDownloadChip';
import { DataTable } from './DataTable';
import type { WorkbookViewerProps } from './lazyAttachmentViewers';
import type { TableData } from './tableData';
import { readXlsx, type XlsxWorkbook } from './xlsxParser';
import { ZipError, type ZipErrorCode } from './zipReader';
import { EmbeddedViewer } from './AttachmentViewer.css';
import { rovingHorizontalIndex } from './rovingNav';
import { Tab } from './TextAttachmentViewer.css';
import { TextViewer, TextViewerHeader } from './TextViewer.css';
import * as css from './XlsxViewer.css';

type Result<T> = { data: T } | { error: ZipErrorCode };
const errorLabels = {
  tooLarge: 'sharedUi.attachmentViewer.previewByteLimit',
  unsupported: 'sharedUi.attachmentViewer.xlsxUnsupported',
  encrypted: 'sharedUi.attachmentViewer.xlsxEncrypted',
  invalid: 'sharedUi.attachmentViewer.xlsxInvalid',
} as const satisfies Record<ZipErrorCode, string>;

function loadResult<T>(
  read: (signal: AbortSignal) => Promise<T>,
  save: (result: Result<T>) => void
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  void read(signal).then(
    (data) => {
      if (!signal.aborted) save({ data });
    },
    (error: unknown) => {
      if (!signal.aborted) save({ error: error instanceof ZipError ? error.code : 'invalid' });
    }
  );
  return () => controller.abort();
}

function WorkbookStatus({ error }: { error?: ZipErrorCode }) {
  const { t } = useTranslation();
  return (
    <div className={css.Message} aria-busy={!error}>
      {error ? (
        <Text role="alert">{t(errorLabels[error])}</Text>
      ) : (
        <Spinner size="200" variant="Secondary" />
      )}
    </div>
  );
}

function WorkbookSheets({ workbook }: { workbook: XlsxWorkbook }) {
  const { t } = useTranslation();
  const id = useId();
  const [active, setActive] = useState(0);
  const [parsed, setParsed] = useState<ReadonlyMap<number, Result<TableData>>>(() => new Map());
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const result = parsed.get(active);
  useEffect(() => {
    if (result) return undefined;
    return loadResult(
      (signal) => workbook.readSheet(active, signal),
      (next) => setParsed((prev) => new Map(prev).set(active, next))
    );
  }, [active, result, workbook]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = rovingHorizontalIndex(event, index, workbook.sheets.length);
    if (next === undefined) return;
    event.preventDefault();
    setActive(next);
    tabs.current[next]?.focus();
  };
  const tabId = (index: number) => `${id}-sheet-${index}`;
  const panelId = `${id}-worksheet`;
  return (
    <>
      <div
        className={css.Sheets}
        role="tablist"
        aria-label={t('sharedUi.attachmentViewer.worksheets')}
      >
        {workbook.sheets.map(({ name }, index) => (
          // eslint-disable-next-line mindroom/no-raw-button -- Workbook tabs own the scroll rail, directional names and roving focus.
          <button
            key={index}
            type="button"
            role="tab"
            id={tabId(index)}
            aria-controls={panelId}
            aria-selected={active === index}
            tabIndex={active === index ? 0 : -1}
            ref={(el) => {
              tabs.current[index] = el;
            }}
            className={classNames(Tab, css.Tab)}
            onClick={() => setActive(index)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <bdi>{revealDirectionControls(name || String(index + 1))}</bdi>
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={tabId(active)}
        className={css.SheetPanel}
        tabIndex={0}
      >
        {result && 'data' in result ? (
          <DataTable
            key={active}
            name={workbook.sheets[active]?.name || String(active + 1)}
            data={result.data}
            showRowNumbers
          />
        ) : (
          <WorkbookStatus error={result?.error} />
        )}
      </div>
    </>
  );
}

export default function XlsxViewer({
  blob,
  name,
  source,
  embedded,
  headerActions,
  requestClose,
}: WorkbookViewerProps) {
  const { t } = useTranslation();
  const [load, setLoad] = useState<{ blob: Blob; id: number; result?: Result<XlsxWorkbook> }>({
    blob,
    id: 0,
  });
  // Discard the previous load before rendering a replacement, even when switching back to an old blob.
  const current = load.blob === blob ? load : { blob, id: load.id + 1 };
  if (current !== load) setLoad(current);
  const { id, result } = current;
  useEffect(
    () =>
      loadResult(
        (signal) => readXlsx(blob, signal),
        (next) => setLoad((prev) => (prev.id === id ? { ...prev, result: next } : prev))
      ),
    [blob, id]
  );
  const shown = revealDirectionControls(name);
  return (
    <div className={classNames(TextViewer, embedded && EmbeddedViewer)}>
      <Header size="400" appearance="inherit" className={TextViewerHeader}>
        {!embedded && (
          <div className={css.Title}>
            <Text title={shown} truncate size="H4">
              {shown}
            </Text>
          </div>
        )}
        {headerActions}
        <AttachmentDownloadChip name={name} source={source} />
        {!embedded && (
          <DialogCloseButton label={t('sharedUi.textViewer.close')} onClick={requestClose} />
        )}
      </Header>
      {result && 'data' in result ? (
        <WorkbookSheets key={id} workbook={result.data} />
      ) : (
        <WorkbookStatus error={result?.error} />
      )}
    </div>
  );
}
