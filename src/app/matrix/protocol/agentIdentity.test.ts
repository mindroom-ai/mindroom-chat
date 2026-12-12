import { isTrustedMindroomResponder } from './roomAgentTrust';
import { KnownMembership } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  hasActiveMindroomAgent,
  isMindroomAgentUserId,
  isMindroomAgentUserIdForViewer,
  isMindroomOwnerUserId,
} from './agentIdentity';

it('rejects malformed agent and viewer IDs', () => {
  const agent = '@mindroom_helper:example.org';
  const viewer = '@alice:example.org';
  expect(isMindroomAgentUserId([agent])).toBe(false);
  expect(isMindroomOwnerUserId(['@mindroom_router:example.org'])).toBe(false);
  expect(isMindroomAgentUserIdForViewer(agent, [viewer])).toBe(false);
  expect(isTrustedMindroomResponder(agent, '@viewer:elsewhere.org')).toBe(false);
});

it('requires a viewer even for an ID in the authenticated roster', () => {
  const agent = '@mindroom_helper:example.org';
  expect(isTrustedMindroomResponder(agent, undefined, undefined, new Set([agent]))).toBe(false);
});

describe('hasActiveMindroomAgent', () => {
  it('recognizes joined and invited MindRoom agents', () => {
    expect(
      hasActiveMindroomAgent([
        { membership: KnownMembership.Join, userId: '@alice:example.org' },
        { membership: KnownMembership.Invite, userId: '@mindroom_helper:example.org' },
      ])
    ).toBe(true);

    expect(
      hasActiveMindroomAgent([
        { membership: KnownMembership.Join, userId: '@mindroom_helper:example.org' },
      ])
    ).toBe(true);
  });

  it('ignores departed agents and active human members', () => {
    expect(
      hasActiveMindroomAgent([
        { membership: KnownMembership.Leave, userId: '@mindroom_helper:example.org' },
        { membership: KnownMembership.Join, userId: '@alice:example.org' },
      ])
    ).toBe(false);
  });
});
