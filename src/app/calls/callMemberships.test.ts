import { describe, expect, it } from 'vitest';
import { MatrixEvent } from 'matrix-js-sdk';
import { CallMembership, type MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc';
import { activeMemberships, callUserIds, membershipIdentity } from './callMemberships';

const membership = (userId: string, deviceId: string, createdTs: number, expired = false) =>
  ({
    userId,
    deviceId,
    createdTs: () => createdTs,
    isExpired: () => expired,
  }) as unknown as CallMembership;

describe('call memberships', () => {
  const session = {
    memberships: [
      membership('@alice:example.org', 'PHONE', 10),
      membership('@bob:example.org', 'LAPTOP', 20, true),
      membership('@alice:example.org', 'LAPTOP', 30),
      membership('@carol:example.org', 'WEB', 40),
    ],
  } as unknown as MatrixRTCSession;

  it('keeps the unexpired devices in join order', () => {
    expect(activeMemberships(session)).toEqual([
      { userId: '@alice:example.org', deviceId: 'PHONE', createdTs: 10 },
      { userId: '@alice:example.org', deviceId: 'LAPTOP', createdTs: 30 },
      { userId: '@carol:example.org', deviceId: 'WEB', createdTs: 40 },
    ]);
  });

  it('counts each person once', () => {
    expect(callUserIds(activeMemberships(session))).toEqual([
      '@alice:example.org',
      '@carol:example.org',
    ]);
  });

  it('names a device by the LiveKit identity the authorization service gives it', () => {
    expect(membershipIdentity({ userId: '@alice:example.org', deviceId: 'PHONE' })).toBe(
      '@alice:example.org:PHONE'
    );
  });

  it('reads screen-only companion metadata from applicationData', () => {
    const companion = {
      userId: '@alice:example.com',
      deviceId: 'IPHONE-screen',
      createdTs: () => 50,
      isExpired: () => false,
      applicationData: {
        type: 'm.call',
        'chat.mindroom.screen_only': true,
        'chat.mindroom.screen_parent_device_id': 'IPHONE',
      },
    } as unknown as CallMembership;
    expect(activeMemberships({ memberships: [companion] })).toEqual([
      {
        userId: '@alice:example.com',
        deviceId: 'IPHONE-screen',
        createdTs: 50,
        screenOnly: true,
        screenParentDeviceId: 'IPHONE',
      },
    ]);
  });
});

// Match the backend's MSC3401 room membership rather than mocking the SDK's applicationData.
it.each([true, false, 'true', 1, null, { enabled: true }, undefined])(
  'reads only a top-level boolean true from a raw MSC3401 membership: %j',
  async (advertised) => {
    const userId = '@agent:example.org';
    const deviceId = 'BOT';
    const createdTs = Date.now();
    const membership = await CallMembership.parseFromEvent(
      new MatrixEvent({
        type: 'org.matrix.msc3401.call.member',
        event_id: '$agent',
        sender: userId,
        state_key: `_${userId}_${deviceId}_m.call`,
        origin_server_ts: createdTs,
        content: {
          application: 'm.call',
          call_id: '',
          scope: 'm.room',
          created_ts: createdTs,
          device_id: deviceId,
          membershipID: `${userId}:${deviceId}`,
          expires: 60_000,
          'm.call.intent': 'audio',
          focus_active: { type: 'livekit', focus_selection: 'oldest_membership' },
          foci_preferred: [{ type: 'livekit', livekit_service_url: 'https://rtc.example.org' }],
          ...(advertised !== undefined
            ? { 'io.mindroom.native_video': advertised, 'io.mindroom.native_camera': advertised }
            : {
                application_data: {
                  'io.mindroom.native_video': true,
                  'io.mindroom.native_camera': true,
                },
              }),
        },
      })
    );
    expect(activeMemberships({ memberships: [membership] })).toEqual([
      {
        userId,
        deviceId,
        createdTs,
        ...(advertised === true && { nativeVideo: true, nativeCamera: true }),
      },
    ]);
  }
);
