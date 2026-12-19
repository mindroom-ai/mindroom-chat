import type { ComponentPropsWithRef } from 'react';
import classNames from 'classnames';
import { InlineLink } from './InlineAction.css';

/** A command that reads like a link in prose, not a boxed action or a navigation anchor. */
export function InlineAction({
  className,
  ...props
}: Omit<ComponentPropsWithRef<'button'>, 'type'>) {
  return <button {...props} className={classNames(InlineLink, className)} type="button" />;
}
