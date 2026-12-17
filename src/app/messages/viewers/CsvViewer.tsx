import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from './DataTable';
import { parseDelimitedText } from './delimitedText';
import { TextAttachmentViewer, type TextAttachmentSourceProps } from './TextAttachmentViewer';

export default function CsvViewer({
  kind,
  ...props
}: TextAttachmentSourceProps & { kind: 'csv' | 'tsv' }) {
  const { t } = useTranslation();
  const { text, name } = props;
  const parsed = useMemo(() => parseDelimitedText(text, kind), [text, kind]);
  return (
    <TextAttachmentViewer
      {...props}
      langName="plaintext"
      renderedScrollable={false}
      tooLargeToRender={parsed.status === 'tooLarge'}
      fallbackMessage={
        parsed.status === 'invalid'
          ? t('sharedUi.attachmentViewer.invalidDelimitedText')
          : undefined
      }
      renderedBody={parsed.status === 'ok' ? <DataTable name={name} data={parsed.data} /> : <></>}
    />
  );
}
