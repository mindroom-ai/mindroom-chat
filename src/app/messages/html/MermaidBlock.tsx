import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import * as css from '../../rich-text/CustomHtml.css';
import { subscribeAppliedTheme } from '../../theme/appliedThemeListeners';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';
import { ImageOverlay } from '../content/ImageOverlay';
import * as mermaidCss from './MermaidBlock.css';
import { readMermaidTheme, renderMermaidDiagram } from './lazyMermaid';
import { MermaidUnavailable } from './MermaidUnavailable';
import { buildMermaidViewerSrc } from './mermaidViewerSvg';

const MERMAID_VIEWER_MAX_ZOOM = 16;

type MermaidView = 'diagram' | 'source';

type RenderState = {
  svg?: string;
  textColor?: string;
  renderedSource?: string;
  failure?: { source: string; detail: unknown };
};

export type MermaidBlockProps = {
  source: string;
  searchMatch: boolean;
  wrap: boolean;
  headerLabel: ReactNode;
  sourceActions: ReactNode;
  copyAction: ReactNode;
  sourceBody: ReactNode;
};

function MermaidDiagramViewer({
  svg,
  textColor,
  label,
}: {
  svg: string;
  textColor?: string;
  label: string;
}) {
  const { t } = useTranslation();
  const passive = useContext(ToolCallMessageContext)?.passive;
  const [viewerRequest, setViewerRequest] = useState<{ viewport?: DOMRectReadOnly }>();
  const viewerSrc = useMemo(
    () =>
      viewerRequest ? buildMermaidViewerSrc(svg, textColor, viewerRequest.viewport) : undefined,
    [viewerRequest, svg, textColor]
  );
  const closeViewer = () => setViewerRequest(undefined);
  const diagram = (
    <span
      className={mermaidCss.MermaidSvg}
      // Output passed through CSP-sandboxed Mermaid strict mode and sanitizeMermaidSvg().
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );

  return (
    <>
      <div
        className={mermaidCss.MermaidViewport}
        role="region"
        aria-label={label}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Native scroll areas need a tab stop for keyboard scrolling.
        tabIndex={0}
      >
        {passive ? (
          diagram
        ) : (
          // eslint-disable-next-line mindroom/no-raw-button -- The diagram box supplies the measured viewport and initial zoom target.
          <button
            type="button"
            className={mermaidCss.MermaidButton}
            aria-label={label}
            data-mermaid-diagram-trigger=""
            data-message-disclosure-toggle=""
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const viewport = e.currentTarget.querySelector('svg')?.getBoundingClientRect();
              setViewerRequest({ viewport });
            }}
          >
            {diagram}
          </button>
        )}
      </div>
      {viewerRequest && !viewerSrc && (
        <span className={mermaidCss.MermaidStatus} role="alert">
          {t('sharedUi.imageContent.failedToLoadImage')}
        </span>
      )}
      {viewerSrc && (
        <ImageOverlay
          src={viewerSrc}
          alt={label}
          allowDownload={false}
          maxZoom={MERMAID_VIEWER_MAX_ZOOM}
          requestClose={closeViewer}
          onImageError={closeViewer}
        />
      )}
    </>
  );
}

/**
 * Renders a fenced `mermaid` block inside the standard `CodeBlock` frame with a Diagram / Source
 * toggle. Automatically switches to Source when `searchMatch` is true, follows applied theme
 * switches, and folds unavailable diagrams (keeping a streaming reply’s source visible).
 */
export function MermaidBlock({
  source,
  searchMatch,
  wrap,
  headerLabel,
  sourceActions,
  copyAction,
  sourceBody,
}: MermaidBlockProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLPreElement>(null);

  // Manual toggle applies for the current `searchMatch` state; when search starts or stops
  // matching, the block returns automatically to Source or Diagram.
  const [viewOverride, setViewOverride] = useState<{ searchMatch: boolean; view: MermaidView }>();
  const preferredView: MermaidView =
    viewOverride && viewOverride.searchMatch === searchMatch
      ? viewOverride.view
      : searchMatch
        ? 'source'
        : 'diagram';

  const [themeRevision, setThemeRevision] = useState(0);
  const streaming = useContext(ToolCallMessageContext)?.streaming;
  const [{ svg, textColor, renderedSource, failure }, setRenderState] = useState<RenderState>({});

  useEffect(() => subscribeAppliedTheme(() => setThemeRevision((rev) => rev + 1)), []);

  const trimmedSource = source.trim();

  useEffect(() => {
    if (preferredView !== 'diagram' || !trimmedSource) return undefined;

    const signal = { cancelled: false };
    const theme = readMermaidTheme(containerRef.current);
    const diagramTextColor = theme.themeVariables.textColor;

    renderMermaidDiagram(trimmedSource, theme, signal).then(
      (svg) => {
        if (!signal.cancelled && svg !== null) {
          setRenderState({
            svg,
            textColor: typeof diagramTextColor === 'string' ? diagramTextColor : undefined,
            renderedSource: trimmedSource,
          });
        }
      },
      (detail: unknown) => {
        if (!signal.cancelled) {
          setRenderState({ failure: { source: trimmedSource, detail } });
        }
      }
    );

    return () => {
      signal.cancelled = true;
    };
  }, [preferredView, trimmedSource, themeRevision]);

  const hasCurrentSvg = svg !== undefined && renderedSource === trimmedSource;
  const showingDiagram = preferredView === 'diagram' && trimmedSource.length > 0 && hasCurrentSvg;
  const failed = !hasCurrentSvg && failure?.source === trimmedSource;
  const showToggle = trimmedSource.length > 0 && (showingDiagram || !failed);
  const toggleLabel = showingDiagram
    ? t('messageCodeBlock.showSource')
    : t('messageCodeBlock.showDiagram');

  const sourceFrame = (
    <pre
      ref={containerRef}
      className={classNames(css.CodeBlock, css.MarginSpaced)}
      data-wrap={wrap}
      data-mermaid-view={showingDiagram ? 'diagram' : 'source'}
    >
      <div className={css.CodeBlockHeader} data-find-ignore="true">
        {headerLabel}
        <div
          className={css.CodeBlockActions}
          role="group"
          aria-label={t('messageCodeBlock.actions')}
          data-code-block-actions=""
        >
          {failed && streaming && preferredView === 'diagram' && (
            <span className={mermaidCss.MermaidStatus} data-find-ignore="true">
              {t('messageCodeBlock.showingSource')}
            </span>
          )}
          {showToggle && (
            // eslint-disable-next-line mindroom/no-raw-button -- The diagram/source switch shares the code toolbar and search view state.
            <button
              type="button"
              className={classNames(css.CodeBlockAction, mermaidCss.MermaidToggle)}
              aria-label={toggleLabel}
              title={toggleLabel}
              data-message-disclosure-toggle={
                showingDiagram || preferredView === 'source' ? '' : undefined
              }
              onClick={() =>
                setViewOverride({ searchMatch, view: showingDiagram ? 'source' : 'diagram' })
              }
            >
              {showingDiagram ? t('messageCodeBlock.source') : t('messageCodeBlock.diagram')}
            </button>
          )}
          {!showingDiagram && sourceActions}
          {copyAction}
        </div>
      </div>
      {showingDiagram ? (
        <MermaidDiagramViewer
          svg={svg}
          textColor={textColor}
          label={t('messageCodeBlock.mermaidDiagram')}
        />
      ) : (
        sourceBody
      )}
    </pre>
  );
  return failed && preferredView === 'diagram' && !streaming ? (
    <MermaidUnavailable source={source} error={failure.detail}>
      {sourceFrame}
    </MermaidUnavailable>
  ) : (
    sourceFrame
  );
}
