import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from './DataTable';
import { parseJsonLines } from './jsonLines';
import { TextAttachmentViewer, type TextAttachmentSourceProps } from './TextAttachmentViewer';
import { DataTable as TableFrame, Banner } from './DataTable.css';

export default function JsonLinesViewer(props: TextAttachmentSourceProps) {
  const { t } = useTranslation();
  const valueLabel = t('sharedUi.attachmentViewer.jsonLineValue');
  const { text, name } = props;
  const result = useMemo(() => parseJsonLines(text, valueLabel), [text, valueLabel]);
  return (
    <TextAttachmentViewer
      {...props}
      langName="json"
      renderedScrollable={false}
      tooLargeToRender={result.status === 'tooLarge'}
      fallbackMessage={
        result.status === 'noObjects' ? t('sharedUi.attachmentViewer.noJsonRecords') : undefined
      }
      renderedBody={
        result.status === 'ok' ? (
          <div className={TableFrame}>
            {result.invalidLines > 0 && (
              <div className={Banner} role="status">
                {t('sharedUi.attachmentViewer.invalidJsonLines', { count: result.invalidLines })}
              </div>
            )}
            <DataTable name={name} data={result.data} />
          </div>
        ) : (
          <></>
        )
      }
    />
  );
}
