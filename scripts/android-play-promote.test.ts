import { spawnSync } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  buildReleaseNotesText,
  createServiceAccountJwt,
  exchangeJwtForAccessToken,
  promoteUploadedPlayRelease,
} from './android-play-promote.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const credentials = {
  client_email: 'play-test@example.com',
  private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
};
const opts = {
  serviceAccountJson: credentials,
  packageName: 'com.mindroom_ai.app',
  tag: 'v2026.12.118',
  track: 'alpha',
  repo: 'mindroom-ai/mindroom-chat',
  nowSeconds: 1_800_000_000,
};
const tokenUrl = 'https://oauth2.googleapis.com/token';
const token = 'fake-play-access-token';
const root = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${opts.packageName}/edits`;
const edit = `${root}/edit%2F1`;
const target = `${edit}/tracks/alpha`;
const version = { versionCode: 26120118, versionName: '2026.12.118' };
const bundle = { bundles: [{ versionCode: String(version.versionCode) }] };
const published = { status: 'completed', versionCodes: [String(version.versionCode)] };
const notes =
  'MindRoom Chat v2026.12.118\n\nSee the GitHub release for full notes:\n' +
  'https://github.com/mindroom-ai/mindroom-chat/releases/tag/v2026.12.118\n';

function mockPlay(...responses: Response[]) {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected fetch'));
  for (const response of [
    Response.json({ access_token: token }),
    Response.json({ id: 'edit/1' }),
    ...responses,
  ]) {
    fetchImpl.mockResolvedValueOnce(response);
  }
  return {
    fetchImpl,
    promote: (track = opts.track) => promoteUploadedPlayRelease({ ...opts, track, fetchImpl }),
    calls: () => fetchImpl.mock.calls.map(([url, init]) => [init?.method, url]),
  };
}

it('posts a form-encoded RS256 assertion with the service account claims and HTTPS audience', async () => {
  const token_uri = 'https://auth.example.com/token';
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ access_token: token }));
  await expect(
    exchangeJwtForAccessToken(
      { ...credentials, token_uri },
      { fetchImpl, nowSeconds: opts.nowSeconds }
    )
  ).resolves.toBe(token);
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: expect.any(URLSearchParams) as unknown,
    redirect: 'error',
  });
  const form = fetchImpl.mock.calls[0]?.[1]?.body as URLSearchParams;
  expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header = '', payload = '', signature = ''] = (form.get('assertion') ?? '').split('.');
  expect(JSON.parse(Buffer.from(header, 'base64url').toString()) as unknown).toEqual({
    alg: 'RS256',
    typ: 'JWT',
  });
  expect(JSON.parse(Buffer.from(payload, 'base64url').toString()) as unknown).toEqual({
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: token_uri,
    iat: opts.nowSeconds,
    exp: opts.nowSeconds + 3600,
  });
  expect(
    createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, signature, 'base64url')
  ).toBe(true);
});

it('preserves the upload notes format and caps release notes at 500 characters', () => {
  expect(buildReleaseNotesText(opts.tag, opts.repo)).toBe(notes);
  expect(buildReleaseNotesText(opts.tag, `owner/${'x'.repeat(500)}`)).toHaveLength(500);
});

it.each([{ bundles: [{ versionCode: version.versionCode - 1 }] }, { bundles: null }, {}])(
  'returns not_uploaded and deletes the edit for %j',
  async (bundles) => {
    const play = mockPlay(Response.json(bundles), new Response(null, { status: 204 }));
    await expect(play.promote()).resolves.toEqual({
      promoted: false,
      status: 'not_uploaded',
      ...version,
    });
    expect(play.calls()).toEqual([
      ['POST', tokenUrl],
      ['POST', root],
      ['GET', `${edit}/bundles`],
      ['DELETE', edit],
    ]);
    expect(play.fetchImpl.mock.calls[1]?.[1]).toMatchObject({
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
  }
);

it.each([
  ['alpha', 200, [{ status: 'completed', versionCodes: ['26120117'] }]],
  ['alpha', 404, []],
  ['alpha', 200, [{ ...published, status: 'draft' }]],
  ['internal', 200, []],
  ['beta', 200, []],
  ['production', 200, []],
])(
  'replaces the %s track (HTTP %i, releases %j) and commits the exact payload',
  async (track, status, releases) => {
    const trackTarget = `${edit}/tracks/${track}`;
    const play = mockPlay(
      Response.json(bundle),
      Response.json({ releases }, { status }),
      Response.json({}),
      Response.json(status === 404 ? {} : { id: 'committed' })
    );
    await expect(play.promote(track)).resolves.toEqual({
      promoted: true,
      status: 'promoted',
      ...version,
      editId: status === 404 ? 'edit/1' : 'committed',
    });
    expect(play.calls().slice(2)).toEqual([
      ['GET', `${edit}/bundles`],
      ['GET', trackTarget],
      ['PUT', trackTarget],
      ['POST', `${edit}:commit`],
    ]);
    expect(JSON.parse(play.fetchImpl.mock.calls[4]?.[1]?.body as string) as unknown).toEqual({
      track,
      releases: [
        { name: opts.tag, ...published, releaseNotes: [{ language: 'en-US', text: notes }] },
      ],
    });
  }
);

it.each([
  ['a single completed release', [published]],
  ['a newer draft', [published, { status: 'draft', versionCodes: ['26120119'] }]],
  ['a newer rollout', [{ status: 'inProgress', versionCodes: ['26120119'] }, published]],
  [
    'retained string codes',
    [{ ...published, versionCodes: ['26110492', String(version.versionCode)] }],
  ],
  ['retained numeric codes', [{ ...published, versionCodes: [26110492, version.versionCode] }]],
])(
  'skips an already published version with %s and deletes the unused edit',
  async (_name, releases) => {
    const play = mockPlay(
      Response.json({ bundles: [{ versionCode: version.versionCode }] }),
      Response.json({ releases }),
      new Response(null, { status: 204 })
    );
    await expect(play.promote()).resolves.toEqual({
      promoted: true,
      status: 'already_published',
      ...version,
    });
    expect(play.calls().slice(2)).toEqual([
      ['GET', `${edit}/bundles`],
      ['GET', target],
      ['DELETE', edit],
    ]);
  }
);

it.each([
  [
    'a newer rollout alongside an older completed release',
    [
      { status: 'completed', versionCodes: ['26120117'] },
      { status: 'inProgress', versionCodes: ['26120119'] },
    ],
    26120119,
  ],
  ['a newer completed release', [{ status: 'completed', versionCodes: [26120119] }], 26120119],
  [
    'newer draft and halted releases',
    [
      { status: 'draft', versionCodes: ['26120119'] },
      { status: 'halted', versionCodes: [26120120, 26120117] },
    ],
    26120120,
  ],
])('refuses to overwrite %s and deletes the unused edit', async (_name, releases, highestCode) => {
  const play = mockPlay(
    Response.json(bundle),
    Response.json({ releases }),
    new Response(null, { status: 204 })
  );
  await expect(play.promote()).rejects.toThrow(
    `Cannot promote Google Play versionCode ${version.versionCode} to ${opts.track}: the track already has newer versionCode ${highestCode}.`
  );
  expect(play.calls().slice(2)).toEqual([
    ['GET', `${edit}/bundles`],
    ['GET', target],
    ['DELETE', edit],
  ]);
});

it('redacts secrets from the Play error and does not mask the error with failed cleanup', async () => {
  const [, pemLine = ''] = credentials.private_key.split('\n');
  const play = mockPlay(
    Response.json(bundle),
    Response.json({}),
    Response.json({}),
    Response.json(
      {
        error: {
          message: `PRIVATE edit expired: ${token}\n${credentials.private_key.trim()}\n${pemLine}`,
        },
      },
      { status: 409 }
    ),
    Response.json({ error: { message: 'Cleanup failed' } }, { status: 500 })
  );
  await expect(play.promote()).rejects.toThrow(
    /^Google Play POST failed \(HTTP 409\): PRIVATE edit expired: \[redacted\] \[redacted\] \[redacted\]$/
  );
  expect(play.calls().slice(-2)).toEqual([
    ['POST', `${edit}:commit`],
    ['DELETE', edit],
  ]);
});

it.each([
  [{ packageName: ' ' }, /package name/],
  [{ tag: '2026.12.118' }, /release tag/],
  [{ track: 'staging' }, /Play track/],
  [{ repo: 'https://github.com/owner/repo' }, /owner\/repo/],
  [{ serviceAccountJson: '{invalid-json' }, /not valid JSON/],
])('rejects invalid input %j before making requests', async (overrides, message) => {
  const fetchImpl = vi.fn<typeof fetch>();
  await expect(promoteUploadedPlayRelease({ ...opts, ...overrides, fetchImpl })).rejects.toThrow(
    message
  );
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each([
  [{ client_email: 'not-an-email' }, /valid client_email/],
  [{ private_key: 'not-a-key' }, /valid RSA private_key/],
  [{ token_uri: 'http://auth.example.com/token' }, /valid HTTPS URL/],
  [{ token_uri: 'not-a-url' }, /valid HTTPS URL/],
])('rejects invalid service account fields %j', (overrides, message) => {
  expect(() => createServiceAccountJwt({ ...credentials, ...overrides })).toThrow(message);
});

it.each([
  [401, { error_description: token }, /^Play OAuth token exchange failed \(HTTP 401\)\.$/],
  [200, { access_token: ' ' }, /no access token/],
])('rejects an unusable token response (HTTP %i)', async (status, body, message) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status }));
  await expect(exchangeJwtForAccessToken(credentials, { fetchImpl })).rejects.toThrow(message);
});

it('runs the CLI with credentials only in the environment and writes Actions outputs to stdout', () => {
  const replies = [{ access_token: token }, { id: 'edit-1' }, bundle, {}, {}, { id: 'committed' }];
  const mock = `const replies = ${JSON.stringify(replies)};
    globalThis.fetch = async () => Response.json(replies.shift());`;
  const args = [
    '--package',
    opts.packageName,
    '--tag',
    opts.tag,
    '--track',
    opts.track,
    '--repo',
    opts.repo,
  ];
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(mock)}`,
      'scripts/android-play-promote.mjs',
      ...args,
    ],
    {
      encoding: 'utf8',
      timeout: 5000,
      env: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify(credentials) },
    }
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe('promoted=true\nversion_code=26120118\nversion_name=2026.12.118\n');
  expect(result.stderr).toBe('Google Play alpha: promoted (2026.12.118, versionCode 26120118).\n');
});
