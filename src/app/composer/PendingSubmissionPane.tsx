import { useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { Box, Icon, Icons, Spinner, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Header, Chip, IconButton } from '../ui/glass/GlassPrimitives';
import { revealDirectionControls } from '../ui/directional';
import { PhoneBackButton } from '../ui/page/PhoneBackButton';
import { bytesToSize } from '../lib/common';
import { useObjectURL } from '../lib/hooks/useObjectURL';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { UploadStatus, type TUploadItem } from '../matrix/state/upload';
import { phoneLayerOpenAtom, phonePageElementAtom } from '../navigation/phoneNavDrawer';
import { roomUploadAtomFamily } from './roomInputAttachmentState';
import { UploadCard, UploadCardProgress } from './upload/UploadCard';
import { pendingUploadSendsAtom, type PendingUploadSend } from './pendingUploadSend';
import * as css from './PendingSubmissionPane.css';
import * as uploadCss from './upload/UploadBoard.css';

/** Selection belongs to the host, not to the send that can outlive it. */
export function usePendingThread(context: string | undefined, open: (id: string) => boolean) {
  const store = useStore();
  const [, render] = useReducer((version: number) => version + 1, 0);
  const selection = useRef<{ context: string; pending: PendingUploadSend }>(undefined);
  const live = useRef({ context, open });
  live.current = { context, open };
  const sends = useAtomValue(pendingUploadSendsAtom);
  const selected = selection.current?.context === context ? selection.current?.pending : undefined;
  useLayoutEffect(
    () => () => {
      selection.current = undefined;
    },
    [context]
  );
  const back = () => {
    selection.current = undefined;
    render();
  };
  return {
    back,
    selected: selected && [...sends.values()].includes(selected) ? selected : undefined,
    select: (pending: PendingUploadSend) => {
      if (!context) return;
      const chosen = { context, pending };
      selection.current = chosen;
      render();
      pending.promote = (id) => {
        if (selection.current !== chosen || live.current.context !== context) return false;
        back();
        if (store.get(phonePageElementAtom) && store.get(phoneLayerOpenAtom)) return false;
        return live.current.open(id);
      };
    },
  };
}

function PendingCard({ item: { file, originalFile } }: { item: TUploadItem }) {
  const uploadAtom = useMemo(() => roomUploadAtomFamily(file), [file]);
  const upload = useAtomValue(uploadAtom);
  const mimeType = originalFile.type || file.type;
  const previewUrl = useObjectURL(
    mimeType.startsWith('image/') && originalFile instanceof Blob ? originalFile : undefined
  );
  const { loaded, total } =
    upload.status === UploadStatus.Loading
      ? upload.progress
      : { loaded: upload.status === UploadStatus.Success ? file.size : 0, total: file.size };
  return (
    <UploadCard
      name={originalFile.name}
      mimeType={mimeType}
      previewUrl={previewUrl}
      after={
        upload.status === UploadStatus.Success && (
          <Icon size="100" src={Icons.Check} style={{ color: color.Success.Main }} />
        )
      }
    >
      <UploadCardProgress
        value={loaded}
        total={total}
        label={revealDirectionControls(originalFile.name)}
      >
        {bytesToSize(originalFile.size)}
      </UploadCardProgress>
    </UploadCard>
  );
}

export function PendingSubmissionPane({
  pending,
  back,
  docked,
  inline,
}: {
  pending: PendingUploadSend;
  back?: () => void;
  docked?: boolean;
  inline?: boolean;
}) {
  const { t } = useTranslation();
  const liveItems = useAtomValue(pending.batch.members);
  const items = pending.admittedPreview ?? liveItems;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const status = (
    <>
      <Spinner size={back ? '200' : '100'} variant="Secondary" />
      <Text as="span" size="H6" role="status" truncate={!back}>
        {pending.cancellable
          ? pending.waitsForModel
            ? t('composer.modelChangeSending')
            : t('composer.pendingSubmission.queuedUntilUploadsFinish')
          : t('featureUi.quickCapture.input.sending')}
      </Text>
    </>
  );
  const body = (
    <div className={classNames(css.ScrollableBody, !back && css.Row)}>
      {pending.caption && (
        <div className={css.CaptionPreview}>
          <Text as="bdi" size="B300" className={css.CaptionText}>
            {revealDirectionControls(pending.caption)}
          </Text>
        </div>
      )}
      {items.length > 0 && (
        <div>
          {items.map((item, index) => (
            <PendingCard key={index} item={item} />
          ))}
        </div>
      )}
    </div>
  );
  const cancel = pending.cancellable && (
    <Chip
      type="button"
      variant="SurfaceVariant"
      fill="Soft"
      size={back ? '500' : '400'}
      radii="Pill"
      before={<Icon size={back ? '100' : '50'} src={Icons.Cross} />}
      onClick={pending.cancel}
      className={css.Cancel}
    >
      <Text as="span" size={back ? 'B400' : 'B300'}>
        {t('threadActions.cancel')}
      </Text>
    </Chip>
  );
  if (!back) {
    return (
      <section
        className={classNames(
          css.Pane,
          css.RowPane,
          items.length > 0 ? css.FileRowPane : css.TextRowPane,
          uploadCss.UploadBoard,
          inline && uploadCss.UploadBoardInline
        )}
        data-pending-submission="row"
      >
        <Header size="400">
          <Box
            className={css.RowStatus}
            grow="Yes"
            alignItems="Center"
            justifyContent="SpaceBetween"
            gap="200"
          >
            <Box alignItems="Center" gap="200" style={{ minInlineSize: 0 }}>
              {status}
            </Box>
            {cancel}
          </Box>
        </Header>
        {body}
      </section>
    );
  }
  const content = (
    <>
      <Box className={css.PaneStatus} alignItems="Center" gap="200">
        {status}
      </Box>
      {body}
      {cancel && <div className={css.PaneFooter}>{cancel}</div>}
    </>
  );
  const backLabel = t('thread.back');
  return (
    <section
      className={classNames(css.Pane, docked ? css.DockedPane : css.FullPane)}
      data-pending-submission="pane"
    >
      <Header size="500" className={css.PaneHeader} appearance="inherit" flat={false}>
        {phone && !docked ? (
          <PhoneBackButton label={backLabel} onBack={back} />
        ) : (
          <IconButton
            type="button"
            variant="SurfaceVariant"
            fill="None"
            size="400"
            radii="Pill"
            aria-label={backLabel}
            onClick={back}
          >
            <Icon data-directional src={Icons.ArrowLeft} />
          </IconButton>
        )}
        <Text as="h2" size="H4" truncate>
          {t('composer.pendingSubmission.startingThread')}
        </Text>
      </Header>
      {docked ? (
        content
      ) : (
        <div className={css.FullPaneStage}>
          <div className={css.FullPaneCard}>{content}</div>
        </div>
      )}
    </section>
  );
}
