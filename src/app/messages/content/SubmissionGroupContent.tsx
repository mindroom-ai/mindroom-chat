import { Icon, IconButton, Icons, Text, type RectCords } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { PopOut, revealDirectionControls } from '../../ui/directional';
import { Menu } from '../../ui/glass/GlassPrimitives';
import { MenuEntry } from '../../ui/MenuEntry';
import { MessageCopyLinkItem, MessageDeleteItem } from '../Message';
import { FileDownloadButton } from './FileHeader';
import { readFileName, readMediaSource, visibleAttachmentFilename } from './MsgTypeRenderers';
import * as css from './SubmissionGroupContent.css';

type Props = {
  anchorId: string;
  caption?: MatrixEvent;
  attachments: readonly MatrixEvent[];
  renderCaption: (caption: MatrixEvent) => ReactNode;
  renderAttachment: (file: MatrixEvent) => ReactNode;
};

/** Only consecutive image runs become a grid, so mixed submissions keep their send order. */
export function SubmissionGroupContent({
  anchorId,
  caption,
  attachments,
  renderCaption,
  renderAttachment,
}: Props) {
  const blocks: MatrixEvent[][] = [];
  const isImage = (event?: MatrixEvent) => event?.getContent().msgtype === 'm.image';
  for (const file of attachments) {
    const last = blocks.at(-1);
    if (last && isImage(last[0]) && isImage(file)) last.push(file);
    else blocks.push([file]);
  }
  const memberId = (event: MatrixEvent) => (event.getId() === anchorId ? undefined : event.getId());
  const file = (event: MatrixEvent) => (
    <div
      key={event.getId()}
      className={css.File}
      data-submission-member-id={memberId(event)}
      data-submission-attachment=""
    >
      {renderAttachment(event)}
    </div>
  );
  return (
    <div className={css.Content} data-submission-group="">
      {caption && (
        <div data-submission-member-id={memberId(caption)} data-submission-caption="">
          {renderCaption(caption)}
        </div>
      )}
      {blocks.map((block) =>
        block.length === 1 ? (
          file(block[0]!)
        ) : (
          <div key={block[0]!.getId()} className={css.Gallery} data-submission-gallery="">
            {block.map(file)}
          </div>
        )
      )}
    </div>
  );
}

export function SubmissionFileControls({
  room,
  event,
  content,
  canDelete,
  inCaption,
}: {
  room: Room;
  event: MatrixEvent;
  content: Record<string, unknown>;
  canDelete: boolean;
  inCaption?: boolean;
}) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<RectCords>();
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => setAnchor(undefined);
  const id = event.getId()!;
  const filename = readFileName(content);
  const source = readMediaSource(content);
  const showFilename = filename && !inCaption && !visibleAttachmentFilename(content);
  const confirmed = isConfirmedMatrixEventId(id);
  const actions = (openDelete?: () => void) => (
    <>
      <IconButton
        ref={trigger}
        size="300"
        radii="300"
        variant="SurfaceVariant"
        aria-label={`${t('mindroomUi.messages.submission.fileOptions')}${filename ? `: ${filename}` : ''}`}
        aria-expanded={!!anchor}
        onClick={(event) =>
          setAnchor(anchor ? undefined : event.currentTarget.getBoundingClientRect())
        }
      >
        <Icon size="100" src={Icons.VerticalDots} />
      </IconButton>
      {anchor && (
        <PopOut
          anchor={anchor}
          position="Bottom"
          align="End"
          offset={4}
          content={
            <FocusTrap
              focusTrapOptions={{
                onDeactivate: close,
                clickOutsideDeactivates: (event) =>
                  !trigger.current?.contains(event.target as Node),
              }}
            >
              <Menu>
                <MessageCopyLinkItem room={room} eventId={id} onClose={close} file />
                {openDelete && (
                  <MenuEntry
                    label={t('mindroomUi.messages.submission.deleteFile')}
                    icon={Icons.Delete}
                    critical
                    onSelect={() => {
                      close();
                      openDelete();
                    }}
                  />
                )}
              </Menu>
            </FocusTrap>
          }
        />
      )}
    </>
  );
  return (
    <div className={css.FileControls}>
      {showFilename && (
        <Text
          as="span"
          size="T200"
          priority="300"
          truncate
          className={css.Filename}
          data-find-searchable="body"
        >
          {revealDirectionControls(filename)}
        </Text>
      )}
      {showFilename && source && (
        <FileDownloadButton
          {...source}
          owner={getEventAttachmentOwner(event)}
          filename={filename}
          mimeType="application/octet-stream"
        />
      )}
      {confirmed &&
        (canDelete ? (
          <MessageDeleteItem room={room} mEvent={event} file renderTrigger={actions} />
        ) : (
          actions()
        ))}
    </div>
  );
}
