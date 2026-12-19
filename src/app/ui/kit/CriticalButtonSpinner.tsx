import { Spinner } from 'folds';
import { CriticalSpinner } from './Button.css';

export function CriticalButtonSpinner({ size }: { size: '50' | '100' | '200' }) {
  return <Spinner size={size} variant="Critical" fill="Solid" className={CriticalSpinner} />;
}
