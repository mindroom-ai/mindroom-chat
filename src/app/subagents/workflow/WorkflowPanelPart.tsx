import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { KitButton } from '../../ui/kit/Button';
import { type PartLoadRetry, lazyPart } from '../../lib/lazyPart';
import { PartUnavailable } from '../../ui/PartUnavailable';
import type { WorkflowPanel } from './WorkflowPanel';

function WorkflowPanelUnavailable({
  onClose,
  retryLoad,
}: ComponentProps<typeof WorkflowPanel> & PartLoadRetry) {
  const { t } = useTranslation();
  return (
    <PartUnavailable retryLoad={retryLoad}>
      <KitButton type="button" fill="None" onClick={onClose}>
        <Text as="span" size="B300">
          {t('mindroomUi.workflowRun.panel.close')}
        </Text>
      </KitButton>
    </PartUnavailable>
  );
}

/** Lazy-loaded workflow graph side panel, kept out of the initial entry bundle. */
export const WorkflowPanelPart = lazyPart(
  () => import('./WorkflowPanel').then((module) => ({ default: module.WorkflowPanel })),
  WorkflowPanelUnavailable
);
