import { useLayoutEffect, useReducer, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { Box, Chip, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Header } from '../ui/glass/GlassPrimitives';
import { SheetTitleBar } from '../ui/DialogChrome.css';
import { revealDirectionControls } from '../ui/directional';
import { UploadStatus, type TUploadItem } from '../matrix/state/upload';
import { phoneLayerOpenAtom, phonePageElementAtom } from '../navigation/phoneNavDrawer';
import { roomUploadAtomFamily } from './roomInputDrafts';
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
  const upload = useAtomValue(roomUploadAtomFamily(file));
  const { loaded, total } =
    upload.status === UploadStatus.Loading
      ? upload.progress
      : { loaded: upload.status === UploadStatus.Success ? file.size : 0, total: file.size };
  return (
    <UploadCard outlined bottom={<UploadCardProgress sentBytes={loaded} totalBytes={total} />}>
      <Text as="bdi" size="H6" truncate>
        {revealDirectionControls(originalFile.name)}
      </Text>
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
  const cancel = pending.cancellable && (
    <Chip type="button" radii="Pill" onClick={pending.cancel}>
      {t('threadActions.cancel')}
    </Chip>
  );
  const status = (
    <Box
      className={!back ? css.RowStatus : undefined}
      alignItems="Center"
      justifyContent="SpaceBetween"
      gap="200"
    >
      <Text size="T200" role="status">
        {pending.cancellable
          ? t('composer.pendingSubmission.queuedUntilUploadsFinish')
          : t('featureUi.quickCapture.input.sending')}
      </Text>
      {!back && cancel}
    </Box>
  );
  const className = classNames(
    css.Pane,
    back ? (docked ? css.DockedPane : css.FullPane) : css.RowPane,
    !back && uploadCss.UploadBoard,
    !back && inline && uploadCss.UploadBoardInline
  );
  return (
    <section className={className} data-pending-submission={back ? 'pane' : 'row'}>
      {back && (
        <Header size="500" className={SheetTitleBar}>
          <Chip type="button" radii="Pill" onClick={back}>
            {t('thread.back')}
          </Chip>
          <Text as="h2" size="H4">
            {t('composer.pendingSubmission.startingThread')}
          </Text>
        </Header>
      )}
      {!back && status}
      <div
        className={classNames(
          css.ScrollableBody,
          !back && css.Row,
          back && !docked && css.FullPaneBody
        )}
      >
        {back && status}
        {pending.caption && (
          <Text as="bdi" size="B300" truncate>
            {revealDirectionControls(pending.caption)}
          </Text>
        )}
        {pending.items.map((item, index) => (
          <PendingCard key={index} item={item} />
        ))}
      </div>
      {back && cancel && (
        <Box className={classNames(css.PaneFooter, !docked && css.FullPaneFooter)}>{cancel}</Box>
      )}
    </section>
  );
}
