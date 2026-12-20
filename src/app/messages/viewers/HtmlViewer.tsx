import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { revealDirectionControls } from '../../ui/directional';
import { Chip } from '../../ui/glass/GlassPrimitives';
import {
  buildHtmlAttachmentDocument,
  CANVAS_ESCAPE_MESSAGE,
  CANVAS_PERMISSIONS,
  CANVAS_WRAPPER_SANDBOX,
  HTML_ATTACHMENT_CLOSE_MESSAGE,
  HTML_ATTACHMENT_READY_MESSAGE,
} from '../canvas/canvasDocument';
import { useCanvasFrame } from '../canvas/canvasFrame';
import { decodeInlinePreviewText, MAX_TEXT_PREVIEW_BYTES } from '../content/fileTextPreview';
import { TextAttachmentViewer, type TextAttachmentSourceProps } from './TextAttachmentViewer';
import * as css from './HtmlViewer.css';

const FRAME_START_TIMEOUT_MS = 15_000;

function HtmlAttachmentFrame({
  blob,
  doc,
  title,
  requestClose,
  embedded,
}: {
  blob: Blob;
  doc: string;
  title: string;
  requestClose: () => void;
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loaded = useRef<string>(undefined);
  const started = useRef<string>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'escaped' | 'error'>('loading');
  const handleLoad = () => {
    // The wrapper is trusted and stays put. A second load means it was replaced.
    if (loaded.current === frameKey) setStatus('escaped');
    loaded.current = frameKey;
  };
  const { generation, ...frameProps } = useCanvasFrame(doc, frameRef, handleLoad);
  const frameKey = `${generation}:${attempt}`;
  const close = useEffectEvent((frame: HTMLIFrameElement) => {
    if (!embedded && document.activeElement === frame) requestClose();
  });
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame || status === 'escaped' || status === 'error') return undefined;
    if (status === 'loading') {
      // Reconnected effects cannot recover a missed ready message or a closed one-shot port.
      if (started.current === frameKey) {
        setAttempt((count) => count + 1);
        return undefined;
      }
      started.current = frameKey;
    }
    let port: MessagePort | undefined;
    const finish = (next: 'ready' | 'error') => {
      clearTimeout(timer);
      setStatus((current) => (current === 'escaped' ? current : next));
    };
    const timer =
      status === 'loading' ? setTimeout(() => finish('error'), FRAME_START_TIMEOUT_MS) : undefined;
    const receive = (event: MessageEvent) => {
      const win = frame.contentWindow;
      if (
        !win ||
        !frame.isConnected ||
        frame !== frameRef.current ||
        event.source !== win ||
        event.origin !== 'null'
      )
        return;
      if (event.data?.type === CANVAS_ESCAPE_MESSAGE) setStatus('escaped');
      if (event.data?.type === HTML_ATTACHMENT_CLOSE_MESSAGE) close(frame);
      if (
        status !== 'loading' ||
        event.data?.type !== HTML_ATTACHMENT_READY_MESSAGE ||
        port ||
        event.ports.length !== 1
      )
        return;
      port = event.ports[0]!;
      port.onmessage = (reply: MessageEvent<unknown>) =>
        finish(reply.data === true ? 'ready' : 'error');
      port.onmessageerror = () => finish('error');
      try {
        port.postMessage(blob);
      } catch {
        finish('error');
      }
    };
    window.addEventListener('message', receive);
    return () => {
      window.removeEventListener('message', receive);
      clearTimeout(timer);
      if (port) {
        port.onmessage = null;
        port.onmessageerror = null;
        port.close();
      }
    };
  }, [blob, frameKey, status]);

  return status === 'escaped' || status === 'error' ? (
    <div className={css.Escape}>
      <Text size="T300" role="alert">
        {t(
          status === 'escaped' ? 'sharedUi.htmlViewer.escaped' : 'sharedUi.fileContent.loadFailed'
        )}
      </Text>
    </div>
  ) : (
    <iframe
      key={frameKey}
      ref={frameRef}
      className={css.Frame}
      title={title}
      aria-busy={status === 'loading'}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The focus trap needs this tab stop to reach the controls inside the frame.
      tabIndex={0}
      sandbox={CANVAS_WRAPPER_SANDBOX}
      allow={CANVAS_PERMISSIONS}
      referrerPolicy="no-referrer"
      {...frameProps}
    />
  );
}

type Props = Omit<TextAttachmentSourceProps, 'text'> & { blob: Blob };

export function HtmlViewer(props: Props) {
  const [mount, setMount] = useState({ blob: props.blob, id: 0 });
  // A ready port is for one attachment and one wrapper document, even when the policy is unchanged.
  const current = mount.blob === props.blob ? mount : { blob: props.blob, id: mount.id + 1 };
  if (current !== mount) setMount(current);
  return <HtmlPreview key={current.id} {...props} />;
}

function HtmlPreview({ blob, ...props }: Props) {
  const { t } = useTranslation();
  const [reloads, setReloads] = useState(0);
  const config = useOptionalClientConfig();
  const libraries = config?.mindroom?.canvas?.libraries === true;
  const remote = config?.mindroom?.canvas?.remoteAssets === true;
  const title = revealDirectionControls(props.name);
  const doc = useMemo(
    () => buildHtmlAttachmentDocument(title, { libraries, remote }),
    [title, libraries, remote]
  );
  const readText = useCallback(async () => {
    if (blob.size > MAX_TEXT_PREVIEW_BYTES)
      throw new Error('HTML source exceeds preview byte limit');
    const text = decodeInlinePreviewText(await blob.arrayBuffer());
    if (text === undefined) throw new Error('Not a text attachment');
    return text;
  }, [blob]);
  const rawUnavailable = blob.size > MAX_TEXT_PREVIEW_BYTES;
  return (
    <TextAttachmentViewer
      {...props}
      langName="html"
      rawUnavailable={rawUnavailable}
      readText={rawUnavailable ? undefined : readText}
      renderedScrollable={false}
      renderedBody={
        <HtmlAttachmentFrame
          key={`${reloads}:${doc}`}
          blob={blob}
          doc={doc}
          title={title}
          requestClose={props.requestClose}
          embedded={props.embedded}
        />
      }
      renderedAction={
        <Chip
          before={<Icon src={Icons.Reload} size="50" />}
          radii="300"
          variant="Secondary"
          onClick={() => setReloads((count) => count + 1)}
        >
          <Text size="B300">{t('sharedUi.htmlViewer.reload')}</Text>
        </Chip>
      }
    />
  );
}
