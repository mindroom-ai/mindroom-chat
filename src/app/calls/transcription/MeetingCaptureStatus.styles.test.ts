import type { StyleRule } from '@vanilla-extract/css';
import { expect, it, vi } from 'vitest';
import { corner } from '../../ui/styles/corners';
import { Strip } from './MeetingCaptureStatus.css';

type Rule = StyleRule | (StyleRule | string)[];
const rules = vi.hoisted(() => new Map<string, Rule>());
vi.mock('@vanilla-extract/css', async (original) => ({
  ...(await original<typeof import('@vanilla-extract/css')>()),
  style: (rule: Rule) => {
    const name = `style-${rules.size}`;
    rules.set(name, rule);
    return name;
  },
}));

it('uses the shared conversation-bar corners for the strip', () => {
  expect(rules.get(Strip)).toContainEqual(
    expect.objectContaining({ borderRadius: corner.composer })
  );
});
