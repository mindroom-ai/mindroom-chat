import type { ComponentPropsWithRef } from 'react';
// eslint-disable-next-line no-restricted-imports -- OverlayLayer owns the Folds portal, backdrop and center.
import { Overlay, OverlayBackdrop, OverlayCenter } from 'folds';

type LayerDivProps = ComponentPropsWithRef<'div'> & {
  [key: `data-${string}`]: string | boolean | undefined;
};

type OverlayLayerProps = LayerDivProps & {
  open?: boolean;
  backdrop?: LayerDivProps;
  center?: true | LayerDivProps;
};

/** Portal, backdrop and optional centering for owners with their own focus and dismissal policy. */
export function OverlayLayer({
  open = true,
  backdrop,
  center,
  children,
  ...props
}: OverlayLayerProps) {
  return (
    <Overlay {...props} open={open} backdrop={<OverlayBackdrop {...backdrop} />}>
      {center ? (
        <OverlayCenter {...(center === true ? undefined : center)}>{children}</OverlayCenter>
      ) : (
        children
      )}
    </Overlay>
  );
}
