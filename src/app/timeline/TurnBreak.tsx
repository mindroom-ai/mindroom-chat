import { useTranslation } from 'react-i18next';
import { TimelineDisclosure } from './TimelineDisclosure';

type TurnBreakProps = {
  /** How many messages the turn holds between its question and its answer. */
  count: number;
  open: boolean;
  onToggle: () => void;
};

/** Folds the middle rows of a finished turn, between its question and answer. */
export function TurnBreak({ count, open, onToggle }: TurnBreakProps) {
  const { t } = useTranslation();
  const label = open
    ? t('mindroomUi.messages.turnFold.hide', { count })
    : t('mindroomUi.messages.turnFold.earlier', { count });
  return <TimelineDisclosure kind="turn" label={label} open={open} onToggle={onToggle} />;
}
