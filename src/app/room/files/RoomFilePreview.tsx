import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Text } from 'folds';
import { bytesToSize } from '../../lib/common';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
} from '../../messages/html/react-custom-html-parser';
import { renderLiveMarkdown } from '../../messages/live/liveMarkdown';
import { ImageViewer } from '../../messages/viewers/ImageViewer';
import { PdfViewer } from '../../messages/viewers/PdfViewer';
import { TextViewer } from '../../messages/viewers/TextViewer';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { FootnoteScopeProvider } from '../../rich-text/Footnote';
import { MessageLinkCardContext, MessageLinkHostContext } from '../../rich-text/messageLinkCards';
import { parseHtml } from '../../rich-text/parseHtml';
import {
  isFootnoteHref,
  sanitizeCustomHtml,
  type SanitizeCustomHtmlOptions,
} from '../../rich-text/sanitize';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { PageScroll } from '../../ui/page/PageScroll';
import { usePanelFrame } from '../../ui/panels/panelFrameContext';
import { decodeInlineContent, type RoomFilesApi } from './api';
import { FileTabs } from './controls';
import { FileDownloadAction, useFileDownload } from './FileDownload';
import { classifyPreview } from './previewClassifier';
import { filesText as s } from './strings';
import {
  RoomFilesError,
  type EntryInfo,
  type RawTicketResponse,
  type RoomFilesQuota,
  type VersionInfo,
} from './types';
import * as css from './RoomFiles.css';

const markdownPolicy: SanitizeCustomHtmlOptions['policy'] = {
  transformTags: {
    a: (tagName, attribs) => {
      const href = attribs.href?.trim() ?? '';
      const safe: Record<string, string> = {};
      if (isFootnoteHref(href) || /^(?:https?:\/\/[^/?#\s]+|mailto:)/i.test(href)) safe.href = href;
      if (attribs.id) safe.id = attribs.id;
      return { tagName, attribs: safe };
    },
    img: (_tagName, attribs) => ({ tagName: 'span', attribs: {}, text: attribs.alt ?? '' }),
  },
};

function MarkdownPreview({ text }: { text: string }) {
  const mx = useMatrixClient();
  const content = useMemo(
    () =>
      parseHtml(
        sanitizeCustomHtml(renderLiveMarkdown(text, { commonMarkHtml: true }) ?? '', {
          policy: markdownPolicy,
        }),
        getReactCustomHtmlParser(mx, undefined, {
          linkifyOpts: LINKIFY_OPTS,
          httpsImages: false,
          mxcImages: false,
          matrixMentions: false,
          showLinkFavicons: false,
        })
      ),
    [mx, text]
  );

  return (
    <div dir="auto" className={css.markdown}>
      <MessageLinkCardContext value={undefined}>
        <MessageLinkHostContext value={undefined}>
          <FootnoteScopeProvider isolate>{content}</FootnoteScopeProvider>
        </MessageLinkHostContext>
      </MessageLinkCardContext>
    </div>
  );
}

const CSP_PREFIX = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />`;

function HtmlPreview({ text, name }: { text: string; name: string }) {
  const html = useMemo(() => {
    // A template parses inertly. Remove document navigation and resource hints (not all of
    // which are covered by default-src) before applying the sandbox and CSP to the result.
    const template = document.createElement('template');
    template.innerHTML = text;
    template.content
      .querySelectorAll(
        'script, iframe, frame, object, embed, base, link, meta, template, noscript, svg, math'
      )
      .forEach((node) => node.remove());
    template.content.querySelectorAll('[href], [ping], [xlink\\:href]').forEach((node) => {
      node.removeAttribute('href');
      node.removeAttribute('ping');
      node.removeAttribute('xlink:href');
    });
    return template.innerHTML;
  }, [text]);
  return (
    <iframe
      title={name}
      className={css.frame}
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={CSP_PREFIX + html}
    />
  );
}

type PreviewProps = {
  roomId: string;
  api: RoomFilesApi;
  entry: EntryInfo;
  version: VersionInfo;
  quota: RoomFilesQuota;
  onBack: () => void;
};
type Loaded =
  | { kind: 'text'; text: string }
  | { kind: 'blob'; src: string; blob: Blob }
  | { kind: 'binary' | 'error' };

export function RoomFilePreview(props: PreviewProps) {
  const key = JSON.stringify([
    props.roomId,
    props.api.origin,
    props.entry.entry_id,
    props.version.version_number,
  ]);
  return <PreviewContents key={key} {...props} />;
}

function PreviewContents({ api, entry, version, quota, onBack }: PreviewProps) {
  const folded = usePanelFrame()?.layout === 'folded';
  const { entry_id: id, name } = entry;
  const { version_number: number, size_bytes: size } = version;
  const classification = useMemo(
    () => classifyPreview(name, version, quota),
    [name, version, quota]
  );
  const { kind } = classification;
  const imageType = classification.kind === 'image' ? classification.mime : undefined;
  const [loaded, setLoaded] = useState<Loaded>();
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<typeof s.rendered | typeof s.raw>(
    kind === 'markdown' ? s.rendered : s.raw
  );
  const tabId = useId();
  const choices = kind === 'html' ? [s.raw, s.rendered] : [s.rendered, s.raw];
  const rich = kind === 'markdown' || kind === 'html';

  useLayoutEffect(() => {
    setLoaded(undefined);
    if (kind === 'binary' || kind === 'video' || kind === 'audio') return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    const read = async () => {
      if (kind === 'image' || kind === 'pdf') {
        const blob = await api.fetchBytes(id, number, size, signal);
        if (signal.aborted) return;
        url = URL.createObjectURL(
          blob.slice(0, blob.size, kind === 'pdf' ? 'application/pdf' : imageType)
        );
        setLoaded({ kind: 'blob', src: url, blob });
      } else {
        const result = await api.content(id, number, signal);
        if (signal.aborted) return;
        const text = decodeInlineContent(result);
        setLoaded(text === undefined ? { kind: 'binary' } : { kind: 'text', text });
      }
    };
    void read().catch((error: unknown) => {
      if (!signal.aborted)
        setLoaded({
          kind:
            error instanceof RoomFilesError && error.code === 'inline_content_too_large'
              ? 'binary'
              : 'error',
        });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, id, number, size, kind, imageType, attempt]);

  // The controls can move into a viewer while a download for this version is in flight.
  const downloadState = useFileDownload({
    api,
    id,
    name,
    version,
    blob: loaded?.kind === 'blob' ? loaded.blob : undefined,
  });
  const download = <FileDownloadAction {...downloadState} />;
  if (loaded?.kind === 'blob' && kind === 'image') {
    return (
      <ImageViewer
        className={css.viewer}
        alt={name}
        src={loaded.src}
        downloadBlob={loaded.blob}
        requestClose={onBack}
        onImageError={() => setLoaded({ kind: 'binary' })}
      />
    );
  }
  if (loaded?.kind === 'blob' && kind === 'pdf') {
    return (
      <>
        <div className={css.strip}>{download}</div>
        <PdfViewer className={css.pdfPreview} name={name} src={loaded.src} requestClose={onBack} />
      </>
    );
  }
  if (loaded?.kind === 'text' && 'lang' in classification) {
    const { text } = loaded;
    const showTabs = rich && (kind === 'html' || text.length <= MAX_TEXT_HIGHLIGHT_LENGTH);
    const rendered = showTabs && mode === s.rendered;
    return (
      <TextViewer
        className={css.viewer}
        name={name}
        text={text}
        langName={text.length <= MAX_TEXT_HIGHLIGHT_LENGTH ? classification.lang : 'text'}
        requestClose={onBack}
        subheader={
          <div className={`${css.row} ${css.strip}`}>
            <Chip type="button" onClick={onBack}>
              {s.back}
            </Chip>
            {showTabs && (
              <FileTabs
                id={tabId}
                label={s.previewMode}
                choices={choices}
                value={mode}
                setValue={setMode}
              />
            )}
            {download}
          </div>
        }
        body={
          rendered ? (
            kind === 'html' ? (
              <HtmlPreview name={name} text={text} />
            ) : (
              <MarkdownPreview text={text} />
            )
          ) : undefined
        }
        viewportProps={
          showTabs
            ? {
                id: `${tabId}-panel`,
                role: 'tabpanel',
                'aria-labelledby': `${tabId}-${choices.indexOf(mode)}`,
              }
            : undefined
        }
        scrollable={!(rendered && kind === 'html')}
      />
    );
  }

  let content: ReactNode;
  if (kind === 'audio' || kind === 'video')
    content = !folded && (
      <MediaPreview
        key={attempt}
        api={api}
        id={id}
        number={number}
        video={kind === 'video'}
        retry={() => setAttempt((value) => value + 1)}
      />
    );
  else if (kind === 'binary' || loaded?.kind === 'binary')
    content = <Text size="T300">{s.binary}</Text>;
  else if (loaded?.kind === 'error')
    content = (
      <>
        <Text role="alert" size="T300">
          {s.previewFailed}
        </Text>
        <Chip type="button" onClick={() => setAttempt((value) => value + 1)}>
          {s.retry}
        </Chip>
      </>
    );
  else
    content = (
      <Text role="status" size="T300">
        {s.loadingItems}
      </Text>
    );

  return (
    <PageScroll contentClassName={css.body}>
      <div className={css.row}>
        <Chip type="button" onClick={onBack}>
          {s.back}
        </Chip>
        {/* ImageViewer provides its own download once the image bytes are available. */}
        {(kind !== 'image' || loaded) && download}
      </div>
      <div className={css.card}>
        <Text as="h3" size="H4">
          {name}
        </Text>
        <Text size="T300">
          {s.version(number)} · {bytesToSize(size)} · {version.mime_type}
        </Text>
        {content}
      </div>
    </PageScroll>
  );
}

function MediaPreview({
  api,
  id,
  number,
  video,
  retry,
}: {
  api: RoomFilesApi;
  id: string;
  number: number;
  video: boolean;
  retry: () => void;
}) {
  const [ticket, setTicket] = useState<RawTicketResponse>();
  const [failed, setFailed] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const media = useRef<HTMLMediaElement | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void api.mintRawTicket(id, number, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setTicket(next);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      }
    );
    return () => controller.abort();
  }, [api, id, number, renewing]);
  // Explicitly stop Range reads as soon as the preview goes away or replaces its ticket.
  useLayoutEffect(() => {
    const element = media.current;
    if (!element || !ticket) return undefined;
    element.src = api.rawUrl(id, ticket.ticket);
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [api, id, ticket, failed]);

  const onError = () => {
    if (!ticket || failed) return;
    if (!renewing && Date.now() >= ticket.expires_at * 1000) {
      setTicket(undefined);
      setRenewing(true);
    } else setFailed(true);
  };
  if (failed)
    return (
      <>
        <Text role="alert" size="T300">
          {s.previewFailed}
        </Text>
        <Chip type="button" onClick={retry}>
          {s.retry}
        </Chip>
      </>
    );
  const props = {
    controls: true,
    preload: 'metadata',
    crossOrigin: 'anonymous' as const,
    onError,
    className: css.media,
  };
  // User-uploaded media has no separate caption resource. Native playback exposes embedded tracks.
  /* eslint-disable jsx-a11y/media-has-caption */
  return video ? (
    <video
      {...props}
      ref={(node) => {
        media.current = node;
      }}
    />
  ) : (
    <audio
      {...props}
      ref={(node) => {
        media.current = node;
      }}
    />
  );
  /* eslint-enable jsx-a11y/media-has-caption */
}
