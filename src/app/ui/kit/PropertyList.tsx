import type { ReactNode } from 'react';
import { Text } from 'folds';
import { SheetSectionLabel } from '../DialogChrome.css';
import * as css from './PropertyList.css';

export type PropertyListProps = { children: ReactNode };
export type PropertyRowProps = PropertyListProps & { label: ReactNode };
export type SectionLabelProps = PropertyListProps;
export type SheetActionsProps = PropertyListProps;

export function PropertyList({ children }: PropertyListProps) {
  return <dl className={css.List}>{children}</dl>;
}

export function PropertyRow({ label, children }: PropertyRowProps) {
  return (
    <div className={css.Row}>
      <Text as="dt" size="T300" className={css.Term}>
        {label}
      </Text>
      <dd className={css.Value}>{children}</dd>
    </div>
  );
}

export function SectionLabel({ children }: SectionLabelProps) {
  return (
    <Text as="h3" size="L400" className={SheetSectionLabel}>
      {children}
    </Text>
  );
}

export function SheetActions({ children }: SheetActionsProps) {
  return <div className={css.Actions}>{children}</div>;
}
