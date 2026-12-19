import React, {
  ReactNode,
  createContext,
  useContext,
  useCallback,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { FocusTrap, type FocusTrapProps } from 'focus-trap-react';
import { Box, Icon, Icons, Spinner, Text } from 'folds';
import { KitButton } from '../../ui/kit/Button';
import { Chip, IconButton, Modal } from '../../ui/glass/GlassPrimitives';
import { OverlayLayer } from '../../ui/OverlayLayer';
import { revealDirectionControls } from '../../ui/directional';
import { SplitIcon } from '../../ui/panels/panelIcons';
import { AttachmentDownloadChip } from '../viewers/AttachmentDownloadChip';
import { DockButton } from '../viewers/TextViewer.css';
import { useViewerFrame } from './viewerFrame';
import { bytesToSize } from '../../lib/common';
import { getMimeTypeBase } from '../../lib/mimeTypes';
import { stopPropagation } from '../../lib/keyboard';
import type { IFileInfo } from '../../matrix/types/common';
import { isNativeFileOpenAvailable } from '../../native/nativeFileSave';
import {
  type AttachmentActionStatus,
  type AttachmentSource,
  toPdfObjectUrl,
  useAttachmentAction,
  useAttachmentObjectUrl,
  useAttachmentSave,
} from './attachmentDownload';
import { getFileLanguageName } from './fileTextPreview';

import {
  AttachmentDockContext,
  AttachmentModeContext,
  type AttachmentDescriptor,
  describeAttachment,
} from '../viewers/attachmentDock';

const isPdfFileMimeType = (mimeType: unknown): boolean =>
  typeof mimeType === 'string' && getMimeTypeBase(mimeType) === 'application/pdf';

// The PDF viewer hands the file to the browser's own PDF display. Browsers without one (Android's
// WebView, Chrome on Android) report `navigator.pdfViewerEnabled` as false and would show an empty
// viewer, so there a PDF offers only its download. Browsers that predate the flag keep the viewer.
const browserShowsPdfInline = (): boolean =>
  typeof navigator === 'undefined' || navigator.pdfViewerEnabled !== false;

type AttachmentProps = AttachmentSource & { body: string };

type ButtonOptions = {
  buttonText?: string;
  errorButtonText?: string;
  buttonSize?: 'md' | 'lg';
};

type TrapOptions = NonNullable<FocusTrapProps['focusTrapOptions']>;

// An outside click or Escape closes a viewer; Escape does not reach handlers behind it.
const DISMISSIBLE = { clickOutsideDeactivates: true, escapeDeactivates: stopPropagation };

type ViewerOverlayProps = {
  /** The dialog's accessible name: the file's name. */
  label: string;
  /** Escape, a click outside, or the viewer closing itself. */
  onClose: () => void;
  /** Start focus on the dialog itself, even while its content is loading. */
  focusDialog?: boolean;
  /** The opener can lose focus while disabled during the download. */
  returnFocusTo?: RefObject<HTMLButtonElement | null>;
  /** A persistent action when the opener was inside a drawer that has closed. */
  fallbackFocusTo?: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
};

const DockCloseContext = createContext<(() => void) | undefined>(undefined);

export function DockAttachmentButton({ descriptor }: { descriptor: AttachmentDescriptor }) {
  const { t } = useTranslation();
  const context = useContext(AttachmentDockContext);
  const mode = useContext(AttachmentModeContext);
  const closeForDock = useContext(DockCloseContext);
  const owner = descriptor.source.owner;
  if (!context || !closeForDock || owner?.roomId !== context.roomId || owner.redacted) return null;
  const label = t('sharedUi.attachmentViewer.dock');
  const dock = () => {
    context.dock(descriptor, mode);
    closeForDock();
  };
  const compactInHeader = descriptor.kind !== 'pdf' && descriptor.kind !== 'xlsx';
  return (
    <Chip
      type="button"
      className={compactInHeader ? DockButton : undefined}
      aria-label={compactInHeader ? label : undefined}
      title={compactInHeader ? label : undefined}
      radii="300"
      variant="Primary"
      onClick={dock}
    >
      {compactInHeader && <Icon src={SplitIcon} size="200" aria-hidden="true" data-directional />}
      <Text as="span" size="B300">
        {label}
      </Text>
    </Chip>
  );
}

/** A viewer in a modal over the page, closed by Escape or a click outside. */
export function ViewerOverlay({
  label,
  onClose,
  focusDialog = false,
  returnFocusTo,
  fallbackFocusTo,
  children,
}: ViewerOverlayProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // FocusTrap reads its options at mount. The return target is resolved on deactivation,
  // so a dock click can suppress focus restoration in the same commit that opens the panel.
  const shouldReturnFocus = useRef(true);
  const closeForDock = () => {
    shouldReturnFocus.current = false;
    onClose();
  };
  const trapOptions: TrapOptions = {
    ...DISMISSIBLE,
    initialFocus: focusDialog ? () => dialogRef.current ?? false : false,
    delayInitialFocus: !focusDialog,
    onDeactivate: onClose,
    setReturnFocus: (previous) => {
      if (!shouldReturnFocus.current) return false;
      const opener = returnFocusTo?.current;
      if (opener?.isConnected) return opener;
      const fallback = fallbackFocusTo?.current;
      return fallback?.isConnected ? fallback : previous;
    },
  };
  const { centerClassName, modalClassName, modalStyle, modalAppearance } = useViewerFrame();
  return (
    <OverlayLayer center={{ className: centerClassName }}>
      <FocusTrap focusTrapOptions={trapOptions}>
        <Modal
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={revealDirectionControls(label)}
          tabIndex={focusDialog ? -1 : undefined}
          size="500"
          appearance={modalAppearance}
          className={modalClassName}
          style={modalStyle}
          // The message under the viewer has its own context menu; keep right-clicks here.
          onContextMenu={(evt: React.MouseEvent) => evt.stopPropagation()}
        >
          <DockCloseContext value={closeForDock}>{children}</DockCloseContext>
        </Modal>
      </FocusTrap>
    </OverlayLayer>
  );
}

type OpenButtonProps = ButtonOptions & {
  body: string;
  status: AttachmentActionStatus;
  /** The label without `buttonText`, such as "Open File". */
  defaultText: string;
  iconOnly?: boolean;
  buttonRef: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
};

/** Opens a viewer; shows a spinner while the file loads and turns red when that failed. */
function OpenButton({
  body,
  status,
  defaultText,
  iconOnly,
  buttonRef,
  onOpen,
  buttonText,
  errorButtonText,
  buttonSize = 'lg',
}: OpenButtonProps) {
  const { t } = useTranslation();
  const busy = status === 'loading';
  const failed = status === 'error';
  const icon = busy ? (
    <Spinner size="100" variant="Secondary" />
  ) : (
    <Icon size="100" src={failed ? Icons.Warning : Icons.Eye} />
  );

  if (iconOnly) {
    return (
      <IconButton
        ref={buttonRef}
        size="300"
        radii="300"
        variant={failed ? 'Critical' : 'SurfaceVariant'}
        aria-label={t('sharedUi.fileContent.openValue1', { value1: revealDirectionControls(body) })}
        data-message-disclosure-toggle=""
        disabled={busy}
        onClick={onOpen}
      >
        {icon}
      </IconButton>
    );
  }

  const label = failed
    ? (errorButtonText ?? t('sharedUi.fileContent.loadFailed'))
    : (buttonText ?? defaultText);
  return (
    <KitButton
      ref={buttonRef}
      size={buttonSize}
      tone={failed ? 'critical' : 'neutral'}
      before={icon}
      data-message-disclosure-toggle=""
      disabled={busy}
      onClick={onOpen}
    >
      <Text as="span" size="B300">
        {label}
      </Text>
    </KitButton>
  );
}

/** What a text viewer is rendered with; matches the TextViewer component's props. */
export type RenderTextViewerProps = {
  name: string;
  text: string;
  langName: string;
  requestClose: () => void;
  headerActions?: ReactNode;
};

type ReadTextFileProps = AttachmentProps &
  ButtonOptions & {
    iconOnly?: boolean;
    renderViewer: (props: RenderTextViewerProps) => ReactNode;
  };

/** Loads a text attachment and shows it in a viewer, with syntax highlighting by file type. */
export function ReadTextFile({
  body,
  mimeType,
  url,
  encInfo,
  owner,
  iconOnly,
  renderViewer,
  ...buttonOptions
}: ReadTextFileProps) {
  const { t } = useTranslation();
  const opener = useRef<HTMLButtonElement>(null);
  const [text, setText] = useState<string>();
  const readText = useCallback((blob: Blob) => blob.text(), []);
  const source = { owner, url, mimeType, encInfo };
  const langName = getFileLanguageName(body, mimeType);
  const [status, read] = useAttachmentAction(source, readText);
  const close = useCallback(() => setText(undefined), []);

  // The file is fetched once; opening it again reads the kept bytes.
  const open = () => {
    read().then(
      (loaded) => {
        if (loaded !== undefined) setText(loaded);
      },
      () => undefined
    );
  };

  return (
    <>
      {text !== undefined && (
        <ViewerOverlay label={body} onClose={close} returnFocusTo={opener}>
          {renderViewer({
            name: body,
            text,
            langName,
            headerActions: (
              <>
                <AttachmentDownloadChip source={source} name={body} iconOnly />
                <DockAttachmentButton
                  descriptor={describeAttachment(source, 'text', body, langName)}
                />
              </>
            ),
            requestClose: close,
          })}
        </ViewerOverlay>
      )}
      <OpenButton
        {...buttonOptions}
        body={body}
        status={status}
        defaultText={t('sharedUi.fileContent.openFile')}
        iconOnly={iconOnly}
        buttonRef={opener}
        onOpen={open}
      />
    </>
  );
}

/** What a PDF viewer is rendered with; matches the PdfViewer component's props. */
type RenderPdfViewerProps = {
  name: string;
  /** A `blob:` URL of the file, typed as PDF. */
  src: string;
  requestClose: () => void;
  headerActions?: ReactNode;
};

type ReadPdfFileProps = AttachmentProps &
  ButtonOptions & {
    iconOnly?: boolean;
    renderViewer: (props: RenderPdfViewerProps) => ReactNode;
  };

/** Loads a PDF attachment into an object URL and shows it in a viewer until it closes. */
export function ReadPdfFile({
  body,
  mimeType,
  url,
  encInfo,
  owner,
  iconOnly,
  renderViewer,
  ...buttonOptions
}: ReadPdfFileProps) {
  const { t } = useTranslation();
  const opener = useRef<HTMLButtonElement>(null);
  const source = { owner, url, mimeType, encInfo };
  // Each opened URL is released when the viewer closes or the attachment unmounts.
  const { status, src, load: open, close } = useAttachmentObjectUrl(source, toPdfObjectUrl);

  return (
    <>
      {src && (
        <ViewerOverlay label={body} onClose={close} returnFocusTo={opener}>
          {renderViewer({
            name: body,
            src,
            requestClose: close,
            headerActions: (
              <DockAttachmentButton descriptor={describeAttachment(source, 'pdf', body)} />
            ),
          })}
        </ViewerOverlay>
      )}
      <OpenButton
        {...buttonOptions}
        body={body}
        status={status}
        defaultText={t('sharedUi.fileContent.openPdf')}
        iconOnly={iconOnly}
        buttonRef={opener}
        onOpen={open}
      />
    </>
  );
}

type ReadXlsxFileProps = AttachmentProps & {
  iconOnly?: boolean;
  renderViewer: (props: {
    descriptor: AttachmentDescriptor;
    requestClose: () => void;
    headerActions: ReactNode;
  }) => ReactNode;
};

/** Open first, so a large or unsupported workbook can still offer its original download. */
export function ReadXlsxFile({
  body,
  mimeType,
  url,
  encInfo,
  owner,
  iconOnly,
  renderViewer,
}: ReadXlsxFileProps) {
  const { t } = useTranslation();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const requestClose = () => setOpen(false);
  const descriptor = describeAttachment({ owner, url, mimeType, encInfo }, 'xlsx', body);
  return (
    <>
      {open && (
        <ViewerOverlay label={body} onClose={requestClose} focusDialog returnFocusTo={opener}>
          {renderViewer({
            descriptor,
            requestClose,
            headerActions: <DockAttachmentButton descriptor={descriptor} />,
          })}
        </ViewerOverlay>
      )}
      <OpenButton
        body={body}
        status="idle"
        defaultText={t('sharedUi.fileContent.openFile')}
        iconOnly={iconOnly}
        buttonRef={opener}
        onOpen={() => setOpen(true)}
      />
    </>
  );
}

type DownloadFileProps = AttachmentProps &
  ButtonOptions & {
    /** The event's `info`; its `size` is shown on the button. */
    info: IFileInfo;
  };

/** A labelled save button with the file size; a failed save turns it into a retry. */
export function DownloadFile({
  body,
  mimeType,
  url,
  encInfo,
  owner,
  info,
  buttonText,
  errorButtonText,
  buttonSize = 'lg',
}: DownloadFileProps) {
  const { t } = useTranslation();
  const [status, save] = useAttachmentSave({ owner, url, mimeType, encInfo }, body);
  const size = bytesToSize(info.size ?? 0);
  const busy = status === 'loading';
  const failed = status === 'error';

  return (
    <KitButton
      size={buttonSize}
      tone={failed ? 'critical' : 'neutral'}
      before={
        busy ? (
          <Spinner size="100" variant="Secondary" />
        ) : (
          <Icon size="100" src={failed ? Icons.Warning : Icons.Download} />
        )
      }
      disabled={busy}
      onClick={() => {
        save().catch(() => undefined);
      }}
    >
      <Text as="span" size="B300">
        {failed
          ? (errorButtonText ?? t('sharedUi.fileContent.retryDownload', { size }))
          : (buttonText ?? t('sharedUi.fileContent.downloadSize', { size }))}
      </Text>
    </KitButton>
  );
}

type FileActionsProps = {
  mimeType: string;
  renderAsPdfFile?: () => ReactNode;
  children?: ReactNode;
};

/** The hover toolbar keeps clear of the attachment's row actions. */
export function FileContent({ mimeType, renderAsPdfFile, children }: FileActionsProps) {
  const opensAsPdf =
    isPdfFileMimeType(mimeType) && (browserShowsPdfInline() || isNativeFileOpenAvailable());
  return (
    <Box alignItems="Center" gap="100" shrink="No" data-file-actions="">
      {opensAsPdf && renderAsPdfFile?.()}
      {children}
    </Box>
  );
}
