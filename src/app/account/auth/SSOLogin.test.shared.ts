import { createElement, type ReactNode } from 'react';
import type { ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';

type Props = { children?: ReactNode; [key: string]: unknown };
const passThrough =
  (tag: string) =>
  ({ children, ...props }: Props) =>
    createElement(tag, props, children);

export const ssoFoldsStubs = (forwardImageProps = false) => ({
  Avatar: passThrough('div'),
  AvatarImage: (props: Props) => createElement('img', forwardImageProps ? props : undefined),
  Box: passThrough('div'),
  Text: passThrough('span'),
});

export const hasSpanLabel = (node: ReactTestInstance, label: string) =>
  node.findAllByType('span').some((span) => span.children.join('') === label);

export const actionByText = (renderer: ReactTestRenderer, label: string) =>
  renderer.root
    .findAll((node) => node.type === 'a' || node.type === 'button')
    .find((node) => hasSpanLabel(node, label));
