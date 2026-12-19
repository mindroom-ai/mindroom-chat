import type { KitButtonProps } from '../kit/Button';
import { Button as kitButton } from '../kit/Button.css';
import { flowActionLink } from './actionLink.css';

type ActionLinkVariants = Required<Pick<KitButtonProps, 'size' | 'tone' | 'fill'>>;

export const actionLinkClass = (variants: ActionLinkVariants): string =>
  `${kitButton(variants)} ${flowActionLink}`;
