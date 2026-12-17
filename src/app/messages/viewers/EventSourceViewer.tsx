import React, { useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { MatrixEventEvent, type MatrixEvent } from 'matrix-js-sdk';
import { Box, Icon, Icons, Text, as } from 'folds';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { Chip, Header } from '../../ui/glass/GlassPrimitives';
import { PageScroll } from '../../ui/page/PageScroll';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { documentIsRightToLeft, revealDirectionControls } from '../../ui/directional';
import { PrismCode } from '../../rich-text/code/ReactPrism';
import {
  buildEventSourceBundle,
  extractEventSummary,
  type EventSourceDocKind,
} from './eventSourceDocuments';
import {
  MAX_RAW_HIGHLIGHT_LENGTH,
  MAX_TREE_NODES,
  analyzeTreeStructure,
  computeTreeFilter,
  exceedsTreeNodeLimit,
  formatTimestampHint,
  type TreeStructureMeta,
} from './jsonSourceTree';
import {
  INITIAL_TREE_VIEW,
  JsonTreeActions,
  JsonTreeFilter,
  JsonTreeView,
  treeToggles,
  type TreeCtx,
  type TreeViewState,
} from './JsonTreeView';
import * as css from './EventSourceViewer.css';
import { useCopyFeedback } from './useViewerCopyFeedback';

const COPIED_ALL_MS = 2000;
const EMPTY_STRUCTURE: TreeStructureMeta = {
  allCollapsibleAtDepthGte1: [],
  defaultCollapsed: new Set(),
};
const EVENT_CHANGE_EVENTS = [
  MatrixEventEvent.Decrypted,
  MatrixEventEvent.Replaced,
  MatrixEventEvent.LocalEventIdReplaced,
  MatrixEventEvent.Status,
] as const;
const DOC_TAB_LABELS = {
  original: 'sharedUi.eventSourceViewer.tabOriginal',
  latestEdit: 'sharedUi.eventSourceViewer.tabLatestEdit',
  decrypted: 'sharedUi.eventSourceViewer.tabDecrypted',
  decryptionError: 'sharedUi.eventSourceViewer.tabDecryptionError',
  encrypted: 'sharedUi.eventSourceViewer.tabEncrypted',
  event: 'sharedUi.eventSourceViewer.tabEvent',
} as const satisfies Record<EventSourceDocKind, string>;

const useEventSourceBundle = (mEvent: MatrixEvent) => {
  const [version, bump] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    let disposed = false;
    let listenedEdit: MatrixEvent | undefined;
    const onChange = () => {
      if (disposed) return;
      const edit =
        typeof mEvent.replacingEvent === 'function'
          ? (getAppliedEdit(mEvent) ?? undefined)
          : undefined;
      if (edit !== listenedEdit) {
        listenedEdit?.off(MatrixEventEvent.Decrypted, onChange);
        listenedEdit =
          typeof edit?.on === 'function' && typeof edit.off === 'function' ? edit : undefined;
        listenedEdit?.on(MatrixEventEvent.Decrypted, onChange);
      }
      bump();
    };
    const onBeforeRedaction = () => queueMicrotask(onChange);
    const canListen = typeof mEvent.on === 'function' && typeof mEvent.off === 'function';
    if (canListen) {
      EVENT_CHANGE_EVENTS.forEach((ev) => mEvent.on(ev, onChange));
      mEvent.on(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
    }
    onChange();
    return () => {
      disposed = true;
      if (canListen) {
        EVENT_CHANGE_EVENTS.forEach((ev) => mEvent.off(ev, onChange));
        mEvent.off(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
      }
      listenedEdit?.off(MatrixEventEvent.Decrypted, onChange);
    };
  }, [mEvent]);

  return useMemo(() => {
    void version;
    return buildEventSourceBundle(mEvent);
  }, [mEvent, version]);
};

type TabViewState = TreeViewState & { raw?: { rawJson: string; value: boolean } };
const INITIAL_TAB_VIEW: TabViewState = INITIAL_TREE_VIEW;

type EventSourceViewerProps = { name: string; mEvent: MatrixEvent; requestClose: () => void };

export const EventSourceViewer = as<'div', EventSourceViewerProps>(
  ({ className, mEvent, name, requestClose, ...props }, ref) => {
    const { t, i18n } = useTranslation();
    const idBase = useId();
    const shownName = revealDirectionControls(name);
    const bundle = useEventSourceBundle(mEvent);

    const [selectedKind, setSelectedKind] = useState<EventSourceDocKind | undefined>(undefined);
    const [filterQuery, setFilterQuery] = useState('');
    const [tabViews, setTabViews] = useState<Partial<Record<EventSourceDocKind, TabViewState>>>({});
    const tabRefs = useRef<Partial<Record<EventSourceDocKind, HTMLButtonElement | null>>>({});

    const activeDoc = bundle.docs.find((doc) => doc.kind === selectedKind) ?? bundle.docs[0];
    const view = tabViews[activeDoc.kind] ?? INITIAL_TAB_VIEW;
    const { copiedId, copy } = useCopyFeedback(
      `${activeDoc.kind}\0${activeDoc.rawJson}\0${bundle.rawAll}`
    );

    useEffect(() => {
      setSelectedKind(undefined);
      setFilterQuery('');
      setTabViews({});
    }, [mEvent]);

    const updateView = (updater: (current: TabViewState) => TabViewState) =>
      setTabViews((prev) => ({
        ...prev,
        [activeDoc.kind]: updater(prev[activeDoc.kind] ?? INITIAL_TAB_VIEW),
      }));

    const summary = extractEventSummary(activeDoc.data);
    const treeExceedsLimit = useMemo(
      () => exceedsTreeNodeLimit(activeDoc.data, MAX_TREE_NODES),
      [activeDoc.data]
    );
    const isRaw = treeExceedsLimit || (view.raw?.rawJson === activeDoc.rawJson && view.raw.value);
    const structure = useMemo(
      () =>
        isRaw ? EMPTY_STRUCTURE : analyzeTreeStructure(activeDoc.data, { eventDefaults: true }),
      [activeDoc.data, isRaw]
    );
    const filter = useMemo(
      () => (isRaw ? null : computeTreeFilter(activeDoc.data, filterQuery)),
      [activeDoc.data, filterQuery, isRaw]
    );
    const revealedRaw = useMemo(
      () => (isRaw ? revealDirectionControls(activeDoc.rawJson) : ''),
      [activeDoc.rawJson, isRaw]
    );

    const updateTreeView = (updater: (current: TreeViewState) => TreeViewState) =>
      updateView((current) => ({ ...current, ...updater(current) }));

    const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      const [nextKey, prevKey] = documentIsRightToLeft()
        ? ['ArrowLeft', 'ArrowRight']
        : ['ArrowRight', 'ArrowLeft'];
      const len = bundle.docs.length;
      const nextIndex =
        event.key === nextKey
          ? (index + 1) % len
          : event.key === prevKey
            ? (index - 1 + len) % len
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? len - 1
                : undefined;
      const nextDoc = nextIndex !== undefined ? bundle.docs[nextIndex] : undefined;
      if (!nextDoc) return;
      event.preventDefault();
      setSelectedKind(nextDoc.kind);
      tabRefs.current[nextDoc.kind]?.focus();
    };

    const metaChips = [
      summary.eventId &&
        (['event_id', 'sharedUi.eventSourceViewer.metaEventId', summary.eventId] as const),
      summary.type && (['type', 'sharedUi.eventSourceViewer.metaType', summary.type] as const),
      summary.sender &&
        (['sender', 'sharedUi.eventSourceViewer.metaSender', summary.sender] as const),
      summary.timestamp !== undefined &&
        ([
          'origin_server_ts',
          'sharedUi.eventSourceViewer.metaTime',
          String(summary.timestamp),
        ] as const),
    ].filter((c): c is Exclude<typeof c, false | '' | undefined> => Boolean(c));

    const treeCtx: TreeCtx = {
      copiedId,
      collapsed: view.collapsed ?? structure.defaultCollapsed,
      foldStrings: view.foldStrings,
      overrides: view.overrides,
      filter,
      language: i18n.language,
      eventDefaults: true,
      ...treeToggles(updateTreeView, structure),
      copy,
    };

    const hasTabs = bundle.docs.length > 1;
    const panelId = `${idBase}-panel`;
    const tabId = (kind: EventSourceDocKind) => `${idBase}-tab-${kind}`;
    const copiedAll = copiedId === 'all';

    return (
      <Box
        direction="Column"
        className={classNames(css.EventSourceViewer, className)}
        {...props}
        ref={ref}
      >
        <Header size="400" appearance="inherit" className={css.ViewerHeader}>
          <Box grow="Yes" style={{ minWidth: 0 }}>
            <Text title={shownName} truncate size="H4">
              {shownName}
            </Text>
          </Box>
          <Chip
            before={copiedAll ? <Icon src={Icons.Check} size="50" /> : undefined}
            onClick={(e: React.MouseEvent<HTMLElement>) =>
              copy('all', bundle.rawAll, e.currentTarget, COPIED_ALL_MS)
            }
            variant={copiedAll ? 'Success' : 'Primary'}
            radii="300"
            style={{ flexShrink: 0 }}
          >
            <Text size="B300">{t('sharedUi.textViewer.copyAll')}</Text>
          </Chip>
          <DialogCloseButton label={t('sharedUi.textViewer.close')} onClick={requestClose} />
        </Header>

        {(metaChips.length > 0 || bundle.isEdited || bundle.isEncrypted) && (
          <div className={css.StripBar}>
            {metaChips.map(([key, labelKey, raw]) => {
              const technical = key !== 'origin_server_ts';
              const display = technical
                ? revealDirectionControls(raw)
                : (formatTimestampHint(summary.timestamp!, i18n.language) ?? raw);
              const isCopied = copiedId === `meta:${key}`;
              const label = `${t('sharedUi.eventSourceViewer.copyField', {
                field: t(labelKey),
              })}: ${display}`;
              return (
                <button
                  key={key}
                  type="button"
                  className={classNames(css.MetaChip, isCopied && css.MetaChipCopied)}
                  title={label}
                  aria-label={label}
                  onClick={(e) => copy(`meta:${key}`, raw, e.currentTarget)}
                >
                  <span className={css.MetaChipLabel}>{t(labelKey)}</span>
                  <span
                    className={classNames(
                      css.MetaChipValue,
                      technical && css.MetaChipValueTechnical
                    )}
                  >
                    {display}
                  </span>
                  {isCopied && <Icon src={Icons.Check} size="50" />}
                </button>
              );
            })}
            {bundle.isEdited && (
              <span className={css.MetaBadgeEdited}>
                {t('sharedUi.eventSourceViewer.badgeEdited')}
              </span>
            )}
            {bundle.isEncrypted && (
              <span className={css.MetaBadgeEncrypted}>
                {t('sharedUi.eventSourceViewer.badgeEncrypted')}
              </span>
            )}
          </div>
        )}

        <div className={css.StripBar}>
          {hasTabs && (
            <div
              role="tablist"
              aria-label={t('sharedUi.eventSourceViewer.documentTabsLabel')}
              className={css.DocTabs}
            >
              {bundle.docs.map((doc, index) => {
                const selected = doc.kind === activeDoc.kind;
                return (
                  <button
                    key={doc.kind}
                    id={tabId(doc.kind)}
                    ref={(el) => {
                      tabRefs.current[doc.kind] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={panelId}
                    tabIndex={selected ? 0 : -1}
                    className={classNames(css.DocTab, selected && css.DocTabActive)}
                    onClick={() => setSelectedKind(doc.kind)}
                    onKeyDown={(e) => handleTabKeyDown(e, index)}
                  >
                    {t(DOC_TAB_LABELS[doc.kind])}
                  </button>
                );
              })}
            </div>
          )}

          <JsonTreeActions
            foldStrings={view.foldStrings}
            structure={structure}
            updateView={updateTreeView}
            isRaw={isRaw}
            styles={css}
          />
          <button
            type="button"
            className={css.ToolbarButton}
            aria-pressed={isRaw}
            disabled={treeExceedsLimit}
            onClick={() =>
              updateView((s) => ({ ...s, raw: { rawJson: activeDoc.rawJson, value: !isRaw } }))
            }
          >
            {t('sharedUi.eventSourceViewer.rawJson')}
          </button>

          <JsonTreeFilter
            filter={filter}
            filterQuery={filterQuery}
            setFilterQuery={setFilterQuery}
            isRaw={isRaw}
            styles={css}
          />
        </div>

        <PageScroll
          className={css.ViewerContent}
          id={hasTabs ? panelId : undefined}
          role={hasTabs ? 'tabpanel' : undefined}
          aria-labelledby={hasTabs ? tabId(activeDoc.kind) : undefined}
        >
          {isRaw ? (
            <pre className={classNames(css.RawPre, 'language-json')}>
              {revealedRaw.length <= MAX_RAW_HIGHLIGHT_LENGTH ? (
                <PrismCode code={revealedRaw} language="json" />
              ) : (
                <code>{revealedRaw}</code>
              )}
            </pre>
          ) : (
            <JsonTreeView value={activeDoc.data} context={treeCtx} styles={css} />
          )}
        </PageScroll>
      </Box>
    );
  }
);
