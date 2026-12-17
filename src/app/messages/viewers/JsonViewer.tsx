import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TextAttachmentViewer, type TextAttachmentSourceProps } from './TextAttachmentViewer';
import { JsonTreeFilter, JsonTreeToolbar } from './JsonTreeControls';
import { INITIAL_TREE_VIEW, JsonTreeView, treeToggles } from './JsonTreeView';
import {
  analyzeTreeStructure,
  computeTreeFilter,
  exceedsTreeNodeLimit,
  sanitizeJsonValue,
} from './jsonSourceTree';
import { useCopyFeedback } from './useViewerCopyFeedback';

const MAX_JSON_CHARS = 2_000_000;

function readJson(text: string): { value: unknown } | 'tooLarge' | 'invalid' {
  if (text.length > MAX_JSON_CHARS) return 'tooLarge';
  try {
    const value: unknown = JSON.parse(text);
    // Validate depth before sanitizing, formatting, or traversing the parsed value.
    if (exceedsTreeNodeLimit(value)) return 'tooLarge';
    return { value: sanitizeJsonValue(value) };
  } catch {
    return 'invalid';
  }
}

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
          context={{
            ...view,
            collapsed: view.collapsed ?? structure.defaultCollapsed,
            copiedId,
            copy,
            filter,
            language: i18n.language,
            ...treeToggles(setView, structure),
          }}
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
      fallbackMessage={t(
        result === 'invalid'
          ? 'sharedUi.attachmentViewer.invalidJson'
          : 'sharedUi.attachmentViewer.tooLargeToRender'
      )}
      renderedBody={<></>}
    />
  );
}
