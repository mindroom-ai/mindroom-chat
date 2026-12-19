import type { Ref } from 'react';
import classNames from 'classnames';
import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { renderPromptText } from '../rich-text/promptText';
import * as css from './roomSchedules.css';

type Props = {
  id: string;
  label: string;
  prompt?: string;
  unavailable?: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  toggleRef?: Ref<HTMLButtonElement>;
};

export function PromptPreview(props: Props) {
  const { t } = useTranslation();
  const { prompt, unavailable, expanded } = props;
  if (prompt === undefined && unavailable === undefined) return null;
  const long = prompt !== undefined && (prompt.length > 180 || prompt.split('\n').length > 3);
  const promptId = `${props.id}-prompt`;
  const toggleLabel = t(expanded ? 'roomSchedules.showLessPrompt' : 'roomSchedules.showFullPrompt');
  return (
    <div className={css.PromptWell} role="region" aria-label={props.label}>
      <Text
        id={promptId}
        as="p"
        size="T300"
        className={classNames(css.Prompt, long && !expanded && css.PromptClamped)}
        dir="auto"
      >
        {prompt === undefined ? unavailable : renderPromptText(prompt)}
      </Text>
      {long && (
        // eslint-disable-next-line mindroom/no-raw-button -- The compact prompt toggle can be scrolled back into view through its optional ref.
        <button
          ref={props.toggleRef}
          type="button"
          className={css.PromptToggle}
          aria-controls={promptId}
          aria-expanded={expanded}
          onClick={() => props.onExpandedChange(!expanded)}
        >
          <Text as="span" size="T200">
            {toggleLabel}
          </Text>
        </button>
      )}
    </div>
  );
}
