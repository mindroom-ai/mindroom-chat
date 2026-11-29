import { type CSSProperties, type HTMLAttributes, type RefObject } from 'react';
import { Icon, Icons, Text } from 'folds';
import * as css from './CompactCardSwipe.css';

export type SwipePointerHandlers = Pick<
  HTMLAttributes<HTMLDivElement>,
  'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture'
>;

export type CompactCardSwipeStripProps = {
  resolved: boolean;
  label: string;
  armed?: boolean;
  ignored?: boolean | undefined;
  ignoreLabel?: string | undefined;
  showResolve?: boolean;
  snoozed?: boolean;
  snoozeLabel?: string | undefined;
  parked?: boolean;
  parkWidth?: number;
  onIgnoreClick?: () => void;
  onSnoozeClick?: () => void;
  onResolveClick?: () => void;
  stripRef?: RefObject<HTMLDivElement | null>;
  'data-tour-swipe'?: string;
} & SwipePointerHandlers &
  Pick<HTMLAttributes<HTMLDivElement>, 'onClickCapture'>;

/** The action strip or split tray revealed behind a swiped compact card; shared with the tour. */
export function CompactCardSwipeStrip({
  resolved,
  label,
  armed = false,
  ignored = false,
  ignoreLabel,
  showResolve = true,
  snoozed = false,
  snoozeLabel,
  parked = false,
  parkWidth,
  onIgnoreClick,
  onSnoozeClick,
  onResolveClick,
  stripRef,
  ...props
}: CompactCardSwipeStripProps) {
  if (snoozeLabel !== undefined || ignoreLabel !== undefined) {
    const items = [
      ignoreLabel !== undefined &&
        ([
          'ignore',
          css.IgnoreButton,
          ignored ? Icons.Eye : Icons.EyeBlind,
          ignoreLabel,
          onIgnoreClick,
        ] as const),
      snoozeLabel !== undefined &&
        (['snooze', css.SnoozeButton, Icons.Clock, snoozeLabel, onSnoozeClick] as const),
      showResolve &&
        ([
          'resolve',
          css.ResolveButton,
          resolved ? Icons.Reload : Icons.Check,
          label,
          onResolveClick,
        ] as const),
    ].filter((item) => item !== false);
    return (
      <div
        ref={stripRef}
        className={css.SwipeTray}
        style={
          parkWidth !== undefined || ignoreLabel !== undefined
            ? ({
                '--swipe-tray-width': parkWidth === undefined ? undefined : `${parkWidth}px`,
                '--swipe-tray-actions': ignoreLabel === undefined ? undefined : items.length,
              } as CSSProperties)
            : undefined
        }
        data-compact-card-swipe="action"
        data-armed={armed ? 'true' : undefined}
        data-parked={parked ? 'true' : undefined}
        data-snoozed={snoozed ? 'true' : undefined}
        data-has-ignore={ignoreLabel !== undefined ? 'true' : undefined}
        data-resolved={resolved ? 'true' : undefined}
        aria-hidden={parked ? undefined : true}
        {...props}
      >
        {items.map(([action, cls, icon, text, onClick]) => (
          <button
            key={action}
            type="button"
            className={`${css.TrayButton} ${cls}`}
            data-compact-card-swipe-action={action}
            tabIndex={parked ? 0 : -1}
            onClick={onClick}
          >
            <Icon size="200" src={icon} />
            <Text size="T200" className={css.TrayLabel}>
              {text}
            </Text>
          </button>
        ))}
      </div>
    );
  }
  return (
    <div
      ref={stripRef}
      className={css.SwipeAction}
      data-compact-card-swipe="action"
      data-armed={armed ? 'true' : undefined}
      data-resolved={resolved ? 'true' : undefined}
      aria-hidden
      {...props}
    >
      <Icon size="200" src={resolved ? Icons.Reload : Icons.Check} />
      <Text size="B300">{label}</Text>
    </div>
  );
}
