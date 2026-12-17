import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Spinner, Text } from 'folds';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { documentIsRightToLeft, revealDirectionControls } from '../../ui/directional';
import { Header } from '../../ui/glass/GlassPrimitives';
import { AttachmentDownloadChip } from './AttachmentDownloadChip';
import { DataTable } from './DataTable';
import type { WorkbookViewerProps } from './lazyAttachmentViewers';
import type { TableData } from './tableData';
import { readXlsx, type XlsxWorkbook } from './xlsxParser';
import { ZipError, type ZipErrorCode } from './zipReader';
import { Tab } from './TextAttachmentViewer.css';
import { TextViewer, TextViewerHeader } from './TextViewer.css';
import * as css from './XlsxViewer.css';

type Result<T> = { data: T } | { error: ZipErrorCode };
const asFailure = (error: unknown): Result<never> => ({
  error: error instanceof ZipError ? error.code : 'invalid',
});
const errorLabels = {
  tooLarge: 'sharedUi.attachmentViewer.previewByteLimit',
  unsupported: 'sharedUi.attachmentViewer.xlsxUnsupported',
  encrypted: 'sharedUi.attachmentViewer.xlsxEncrypted',
  invalid: 'sharedUi.attachmentViewer.xlsxInvalid',
} as const satisfies Record<ZipErrorCode, string>;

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
    const controller = new AbortController();
    const { signal } = controller;
    const save = (next: Result<TableData>) => {
      if (!signal.aborted) setParsed((prev) => new Map(prev).set(active, next));
    };
    void workbook.readSheet(active, signal).then(
      (data) => save({ data }),
      (error: unknown) => save(asFailure(error))
    );
    return () => controller.abort();
  }, [active, result, workbook]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const [forward, back] = documentIsRightToLeft()
      ? ['ArrowLeft', 'ArrowRight']
      : ['ArrowRight', 'ArrowLeft'];
    const count = workbook.sheets.length;
    let next: number;
    if (event.key === forward) next = (index + 1) % count;
    else if (event.key === back) next = (index + count - 1) % count;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = count - 1;
    else return;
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
  const [workbook, setWorkbook] = useState<Result<XlsxWorkbook>>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const save = (result: Result<XlsxWorkbook>) => {
      if (!signal.aborted) setWorkbook(result);
    };
    void readXlsx(blob, signal).then(
      (data) => save({ data }),
      (error: unknown) => save(asFailure(error))
    );
    return () => controller.abort();
  }, [blob]);
  const shown = revealDirectionControls(name);
  return (
    <div className={TextViewer}>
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
      {workbook && 'data' in workbook ? (
        <WorkbookSheets workbook={workbook.data} />
      ) : (
        <WorkbookStatus error={workbook?.error} />
      )}
    </div>
  );
}
