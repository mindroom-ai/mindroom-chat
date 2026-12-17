import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TextAttachmentViewer, type TextAttachmentSourceProps } from './TextAttachmentViewer';
import { JsonTreeFilter, JsonTreeToolbar } from './JsonTreeControls';
import { INITIAL_TREE_VIEW, JsonTreeView, createTreeContext } from './JsonTreeView';
import { analyzeTreeStructure, computeTreeFilter } from './jsonSourceTree';
import { readJson } from './readJson';
import { useCopyFeedback } from './useViewerCopyFeedback';

function RenderedJson({ value, ...props }: TextAttachmentSourceProps & { value: unknown }) {
  const { i18n } = useTranslation();
  const [view, setView] = useState(INITIAL_TREE_VIEW);
  const [query, setQuery] = useState('');
  const structure = useMemo(() => analyzeTreeStructure(value, { eventDefaults: false }), [value]);
  const filter = useMemo(() => computeTreeFilter(value, query), [value, query]);
  const { copiedId, copy } = useCopyFeedback('json');
  return (
    <TextAttachmentViewer
      {...props}
      langName="json"
      renderedAction={
        <>
          <JsonTreeToolbar
            foldStrings={view.foldStrings}
            structure={structure}
            updateView={setView}
          />
          <JsonTreeFilter filter={filter} filterQuery={query} setFilterQuery={setQuery} />
        </>
      }
      renderedBody={
        <JsonTreeView
          value={value}
          context={createTreeContext(view, structure, setView, {
            copiedId,
            copy,
            filter,
            language: i18n.language,
          })}
        />
      }
    />
  );
}

export default function JsonViewer(props: TextAttachmentSourceProps) {
  const { t } = useTranslation();
  const { text } = props;
  const result = useMemo(() => readJson(text), [text]);
  if (typeof result === 'object') return <RenderedJson {...props} value={result.value} />;
  return (
    <TextAttachmentViewer
      {...props}
      langName="json"
      tooLargeToRender={result === 'tooLarge'}
      fallbackMessage={
        result === 'invalid' ? t('sharedUi.attachmentViewer.invalidJson') : undefined
      }
      renderedBody={<></>}
    />
  );
}
