import type { ComponentPropsWithRef } from 'react';
import classNames from 'classnames';
import { InlineLink } from './InlineAction.css';

/** A command that reads like a link in prose, not a boxed action or a navigation anchor. */
export function InlineAction({
  className,
  ...props
}: Omit<ComponentPropsWithRef<'button'>, 'type'>) {
  // eslint-disable-next-line mindroom/no-raw-button -- The prose control supplies native activation and forwards the ref without a boxed face.
  return <button {...props} className={classNames(InlineLink, className)} type="button" />;
}
