import type { ReactNode } from 'react';
import * as css from './PropertyList.css';

export type PropertyListProps = { children: ReactNode };
export type PropertyRowProps = PropertyListProps & { label: ReactNode };
export type SectionLabelProps = PropertyListProps;
export type SheetActionsProps = PropertyListProps & { layout?: 'inline' | 'stacked' };

export function PropertyList({ children }: PropertyListProps) {
  return <dl className={css.List}>{children}</dl>;
}

export function PropertyRow({ label, children }: PropertyRowProps) {
  return (
    <div className={css.Row}>
      <dt className={css.Term}>{label}</dt>
      <dd className={css.Value}>{children}</dd>
    </div>
  );
}

export function SectionLabel({ children }: SectionLabelProps) {
  return <h3 className={css.SectionLabel}>{children}</h3>;
}

export function SheetActions({ children, layout = 'inline' }: SheetActionsProps) {
  return <div className={layout === 'stacked' ? css.ActionsStacked : css.Actions}>{children}</div>;
}
