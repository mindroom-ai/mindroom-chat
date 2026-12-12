import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { MAX_CANVAS_DOCUMENT_BYTES } from '../../matrix/protocol/chatUiProtocol';
import { revealDirectionControls } from '../../ui/directional';
import { Chip } from '../../ui/glass/GlassPrimitives';
import {
  buildHtmlAttachmentDocument,
  canvasDocumentKey,
  CANVAS_ESCAPE_MESSAGE,
  CANVAS_PERMISSIONS,
  CANVAS_WRAPPER_SANDBOX,
  HTML_ATTACHMENT_CLOSE_MESSAGE,
} from '../canvas/canvasDocument';
import { useCanvasFrame } from '../canvas/canvasFrame';
import { TextAttachmentViewer, type TextAttachmentSourceProps } from './TextAttachmentViewer';
import * as css from './HtmlViewer.css';

function HtmlAttachmentFrame({
  doc,
  title,
  requestClose,
  embedded,
}: {
  doc: string;
  title: string;
  requestClose: () => void;
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loaded = useRef(false);
  const [escaped, setEscaped] = useState(false);
  const handleLoad = () => {
    // The wrapper is trusted and stays put. A second load means it was replaced.
    if (loaded.current) setEscaped(true);
    loaded.current = true;
  };
  const { generation, ...frameProps } = useCanvasFrame(doc, frameRef, handleLoad);
  useLayoutEffect(() => {
    const receive = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow || event.origin !== 'null') return;
      if (event.data?.type === CANVAS_ESCAPE_MESSAGE) setEscaped(true);
      if (
        !embedded &&
        event.data?.type === HTML_ATTACHMENT_CLOSE_MESSAGE &&
        document.activeElement === frame
      ) {
        requestClose();
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [embedded, requestClose]);

  return escaped ? (
    <div className={css.Escape}>
      <Text size="T300" role="alert">
        {t('sharedUi.htmlViewer.escaped')}
      </Text>
    </div>
  ) : (
    <iframe
      key={generation}
      ref={frameRef}
      className={css.Frame}
      title={title}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The focus trap needs this tab stop to reach the controls inside the frame.
      tabIndex={0}
      sandbox={CANVAS_WRAPPER_SANDBOX}
      allow={CANVAS_PERMISSIONS}
      referrerPolicy="no-referrer"
      {...frameProps}
    />
  );
}

function HtmlAttachmentPage({
  name,
  text,
  requestClose,
  embedded,
}: Pick<TextAttachmentSourceProps, 'name' | 'text' | 'requestClose' | 'embedded'>) {
  const config = useOptionalClientConfig();
  const libraries = config?.mindroom?.canvas?.libraries === true;
  const remote = config?.mindroom?.canvas?.remoteAssets === true;
  const title = revealDirectionControls(name);
  const { doc, key } = useMemo(() => {
    const document = buildHtmlAttachmentDocument(text, title, { libraries, remote });
    return { doc: document, key: canvasDocumentKey(document) };
  }, [libraries, remote, text, title]);

  return (
    <HtmlAttachmentFrame
      key={key}
      doc={doc}
      title={title}
      requestClose={requestClose}
      embedded={embedded}
    />
  );
}

export function HtmlViewer(props: TextAttachmentSourceProps) {
  const { t } = useTranslation();
  const [reloads, setReloads] = useState(0);
  return (
    <TextAttachmentViewer
      {...props}
      langName="html"
      tooLargeToRender={props.text.length > MAX_CANVAS_DOCUMENT_BYTES}
      renderedScrollable={false}
      renderedBody={
        <HtmlAttachmentPage
          key={reloads}
          name={props.name}
          text={props.text}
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
