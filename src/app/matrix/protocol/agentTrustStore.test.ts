import { ClientEvent, createClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { markClientClosed } from '../client/closeClient';
import {
  getAgentTrustVersion,
  getKnownMindroomAgents,
  getKnownMindroomAgentsVersion,
  publishKnownMindroomAgents,
  registerTrustClient,
  setKnownMindroomAgents,
  subscribeAgentTrust,
  subscribeKnownMindroomAgents,
  subscribeRoomAgentTrust,
} from './agentTrustStore';

const VIEWER = '@alice:example.org';
const PREFIX_AGENT = '@mindroom_helper:example.org';
const CUSTOM_AGENT = '@helper:example.org';
const FOREIGN_AGENT = '@helper:foreign.example';

afterEach(() => setKnownMindroomAgents(VIEWER, new Set()));

it('notifies the directory without invalidating trust for prefix and foreign agents', () => {
  const onKnownAgents = vi.fn();
  const onTrust = vi.fn();
  const unsubscribeKnownAgents = subscribeKnownMindroomAgents(onKnownAgents);
  const unsubscribeTrust = subscribeAgentTrust(onTrust);
  try {
    const trustVersion = getAgentTrustVersion();
    const knownVersion = getKnownMindroomAgentsVersion();
    const ids = new Set([PREFIX_AGENT, FOREIGN_AGENT]);

    setKnownMindroomAgents(VIEWER, ids);
    expect(getKnownMindroomAgents(VIEWER)).toEqual(ids);
    expect(getKnownMindroomAgentsVersion()).toBe(knownVersion + 1);
    expect(onKnownAgents).toHaveBeenCalledOnce();

    setKnownMindroomAgents(VIEWER, new Set([FOREIGN_AGENT, PREFIX_AGENT]));
    expect(getKnownMindroomAgentsVersion()).toBe(knownVersion + 1);
    expect(onKnownAgents).toHaveBeenCalledOnce();

    setKnownMindroomAgents(VIEWER, new Set());
    expect(getKnownMindroomAgents(VIEWER)).toBeUndefined();
    expect(getKnownMindroomAgentsVersion()).toBe(knownVersion + 2);
    expect(onKnownAgents).toHaveBeenCalledTimes(2);
    expect(getAgentTrustVersion()).toBe(trustVersion);
    expect(onTrust).not.toHaveBeenCalled();
  } finally {
    unsubscribeKnownAgents();
    unsubscribeTrust();
  }
});

it('invalidates trust only when a same-homeserver custom agent is added or removed', () => {
  setKnownMindroomAgents(VIEWER, new Set([PREFIX_AGENT]));
  const onTrust = vi.fn();
  const unsubscribe = subscribeAgentTrust(onTrust);
  try {
    const trustVersion = getAgentTrustVersion();

    setKnownMindroomAgents(VIEWER, new Set([PREFIX_AGENT, CUSTOM_AGENT]));
    expect(getAgentTrustVersion()).toBe(trustVersion + 1);
    expect(onTrust).toHaveBeenCalledOnce();

    setKnownMindroomAgents(VIEWER, new Set([FOREIGN_AGENT, CUSTOM_AGENT]));
    expect(getAgentTrustVersion()).toBe(trustVersion + 1);
    expect(onTrust).toHaveBeenCalledOnce();

    setKnownMindroomAgents(VIEWER, new Set([FOREIGN_AGENT]));
    expect(getAgentTrustVersion()).toBe(trustVersion + 2);
    expect(onTrust).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});

it('clears the directory and notifies subscribers when the last client for the viewer disposes', () => {
  const options = { baseUrl: 'https://example.org', userId: VIEWER };
  const first = createClient(options);
  const disposeFirst = registerTrustClient(first);
  const disposeLast = registerTrustClient(createClient(options));
  const ids = new Set([PREFIX_AGENT]);
  publishKnownMindroomAgents(first, ids);
  const onKnownAgents = vi.fn();
  const unsubscribe = subscribeKnownMindroomAgents(onKnownAgents);
  try {
    const knownVersion = getKnownMindroomAgentsVersion();
    disposeFirst();
    expect(getKnownMindroomAgents(VIEWER)).toEqual(ids);
    expect(getKnownMindroomAgentsVersion()).toBe(knownVersion);
    expect(onKnownAgents).not.toHaveBeenCalled();

    disposeLast();
    expect(getKnownMindroomAgents(VIEWER)).toBeUndefined();
    expect(getKnownMindroomAgentsVersion()).toBe(knownVersion + 1);
    expect(onKnownAgents).toHaveBeenCalledOnce();
  } finally {
    disposeFirst();
    disposeLast();
    unsubscribe();
  }
});

it('disposes trust on client close and ignores late registration, subscriptions and roster results', () => {
  const client = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const ids = new Set([CUSTOM_AGENT]);
  registerTrustClient(client);
  publishKnownMindroomAgents(client, ids);
  const onTrust = vi.fn();
  subscribeAgentTrust(onTrust, client);

  markClientClosed(client);
  expect(getKnownMindroomAgents(VIEWER)).toBeUndefined();
  registerTrustClient(client);
  subscribeAgentTrust(onTrust, client);
  publishKnownMindroomAgents(client, ids);
  expect(getKnownMindroomAgents(VIEWER)).toBeUndefined();
  expect(client.listenerCount(ClientEvent.Room)).toBe(0);

  setKnownMindroomAgents(VIEWER, ids);
  expect(onTrust).not.toHaveBeenCalled();
});

it('notifies room-scoped listeners about their own room and global trust changes', () => {
  const client = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const dispose = registerTrustClient(client);
  const roomId = '!room:example.org';
  const listener = vi.fn();
  const unsubscribe = subscribeRoomAgentTrust(roomId, listener, client);
  try {
    client.emit(ClientEvent.Room, new Room('!other:example.org', client, VIEWER));
    expect(listener).not.toHaveBeenCalled();
    client.emit(ClientEvent.Room, new Room(roomId, client, VIEWER));
    expect(listener).toHaveBeenCalledOnce();
    setKnownMindroomAgents(VIEWER, new Set([CUSTOM_AGENT]));
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    dispose();
  }
});
