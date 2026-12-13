import React, { type ComponentPropsWithoutRef, type ReactNode, useId } from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import IconAlertOctagon from '@tabler/icons-react/icons/IconAlertOctagon';
import IconAlertTriangle from '@tabler/icons-react/icons/IconAlertTriangle';
import IconBulb from '@tabler/icons-react/icons/IconBulb';
import IconInfoCircle from '@tabler/icons-react/icons/IconInfoCircle';
import IconMessageReport from '@tabler/icons-react/icons/IconMessageReport';
import * as css from './Callout.css';
import type { CalloutType } from './extractCallout';

const CALLOUT_TITLE_KEYS = {
  note: 'sharedUi.callout.note',
  tip: 'sharedUi.callout.tip',
  important: 'sharedUi.callout.important',
  warning: 'sharedUi.callout.warning',
  caution: 'sharedUi.callout.caution',
} as const satisfies Record<CalloutType, string>;

const CALLOUT_ICONS: Record<CalloutType, typeof IconInfoCircle> = {
  note: IconInfoCircle,
  tip: IconBulb,
  important: IconMessageReport,
  warning: IconAlertTriangle,
  caution: IconAlertOctagon,
};

type CalloutProps = ComponentPropsWithoutRef<'aside'> & {
  type: CalloutType;
  children?: ReactNode;
  /** Optional renderer for the localized title (e.g. search-match highlighting). */
  renderTitle?: (title: string) => ReactNode;
};

/** Renders a GitHub-style alert callout with a semantic tone, icon, localized title, and body. */
export function Callout({ type, children, className, renderTitle, ...props }: CalloutProps) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const Icon = CALLOUT_ICONS[type];
  const title = t(CALLOUT_TITLE_KEYS[type]);
  const hasBody = React.Children.toArray(children).length > 0;

  return (
    <aside
      {...props}
      dir={i18n.dir()}
      role="note"
      aria-labelledby={titleId}
      data-callout-type={type}
      className={classNames(css.Callout({ tone: type }), className)}
    >
      <div id={titleId} className={css.Header({ tone: type })}>
        <Icon size={16} stroke={1.8} className={css.Icon} aria-hidden="true" />
        <span>{renderTitle ? renderTitle(title) : title}</span>
      </div>
      {hasBody && (
        <div className={css.Body} dir="auto">
          {children}
        </div>
      )}
    </aside>
  );
}
