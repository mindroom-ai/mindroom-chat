// @ts-check
import { createPrivateKey, createSign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolveAndroidVersionMetadata } from './android-ci-version.mjs';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const JWT_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const PLAY_URL = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const PLAY_TRACKS = ['internal', 'alpha', 'beta', 'production'];

/** @typedef {{ client_email?: string, private_key?: string, token_uri?: string }} ServiceAccount */
/** @typedef {{ fetchImpl?: typeof fetch, nowSeconds?: number }} OAuthOptions */

/** @param {string} tag @param {string} repo */
export const buildReleaseNotesText = (tag, repo) =>
  `MindRoom Chat ${tag}\n\nSee the GitHub release for full notes:\nhttps://github.com/${repo}/releases/tag/${tag}\n`.slice(
    0,
    500
  );

/** @param {ServiceAccount} credentials @param {{ nowSeconds?: number }} [options] */
export function createServiceAccountJwt(credentials, options = {}) {
  const { client_email, private_key, token_uri = TOKEN_URL } = credentials ?? {};
  if (typeof client_email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(client_email)) {
    throw new Error('Play service account must have a valid client_email.');
  }
  if (typeof token_uri !== 'string' || URL.parse(token_uri)?.protocol !== 'https:') {
    throw new Error('Play service account token_uri must be a valid HTTPS URL.');
  }
  /** @param {object} value */
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const claims = { iss: client_email, scope: SCOPE, aud: token_uri, iat, exp: iat + 3600 };
  const data = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`;
  try {
    if (typeof private_key !== 'string') throw new Error();
    const key = createPrivateKey(private_key);
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
    return `${data}.${createSign('RSA-SHA256').update(data).sign(key, 'base64url')}`;
  } catch {
    throw new Error('Play service account must have a valid RSA private_key.');
  }
}

/** @param {typeof fetch} fetchImpl @param {string} url @param {RequestInit} init @param {string} operation */
async function request(fetchImpl, url, init, operation) {
  try {
    return await fetchImpl(url, { ...init, redirect: 'error' });
  } catch {
    throw new Error(`${operation}: request failed.`);
  }
}

/** @param {ServiceAccount} credentials @param {OAuthOptions} [options] */
export async function exchangeJwtForAccessToken(
  credentials,
  { fetchImpl = fetch, nowSeconds } = {}
) {
  const assertion = createServiceAccountJwt(credentials, { nowSeconds });
  const body = new URLSearchParams({ grant_type: JWT_GRANT, assertion });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const init = { method: 'POST', headers, body };
  const response = await request(
    fetchImpl,
    credentials.token_uri || TOKEN_URL,
    init,
    'Play OAuth token exchange'
  );
  if (!response.ok) throw new Error(`Play OAuth token exchange failed (HTTP ${response.status}).`);
  const token = (await response.json().catch(() => null))?.access_token;
  if (typeof token !== 'string' || !token.trim())
    throw new Error('Play OAuth response has no access token.');
  return token;
}

/**
 * @param {OAuthOptions & { serviceAccountJson: string | ServiceAccount, packageName: string, tag: string, track: string, repo: string }} options
 * @returns {Promise<import('./android-ci-version.mjs').AndroidVersionMetadata & { promoted: boolean, status: 'not_uploaded' | 'already_published' | 'promoted', editId?: string }>}
 */
export async function promoteUploadedPlayRelease({
  serviceAccountJson,
  packageName,
  tag,
  track,
  repo,
  fetchImpl = fetch,
  nowSeconds,
}) {
  if (typeof packageName !== 'string' || !packageName.trim())
    throw new Error('Android package name is required.');
  const version = resolveAndroidVersionMetadata(tag);
  tag = tag.trim();
  if (!PLAY_TRACKS.includes(track))
    throw new Error(`Play track must be one of: ${PLAY_TRACKS.join(', ')}.`);
  if (typeof repo !== 'string' || !/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(repo))
    throw new Error('GitHub repository must be owner/repo.');

  /** @type {ServiceAccount} */
  let credentials;
  try {
    credentials =
      typeof serviceAccountJson === 'string' ? JSON.parse(serviceAccountJson) : serviceAccountJson;
  } catch {
    throw new Error('Play service account is not valid JSON.');
  }
  const token = await exchangeJwtForAccessToken(credentials, { fetchImpl, nowSeconds });
  const privateKey = credentials.private_key?.trim();
  const secrets = [
    token,
    encodeURIComponent(token),
    credentials.client_email,
    privateKey,
    ...(privateKey
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length >= 16 && !line.startsWith('-----')) ?? []),
  ];
  const root = `${PLAY_URL}/${encodeURIComponent(packageName)}/edits`;

  /** @param {string} method @param {string} path @param {{ body?: object, allowNotFound?: boolean }} [options] */
  async function play(method, path, { body, allowNotFound = false } = {}) {
    const operation = `Google Play ${method}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      ...(body && { 'Content-Type': 'application/json' }),
    };
    const init = { method, headers, body: body && JSON.stringify(body) };
    const response = await request(fetchImpl, `${root}${path}`, init, operation);
    if (allowNotFound && response.status === 404) return {};
    if (response.ok && (method === 'PUT' || method === 'DELETE')) return {};
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = data?.error?.message ?? data?.error?.status;
      let summary = typeof detail === 'string' ? detail : 'request failed';
      for (const secret of secrets) if (secret) summary = summary.replaceAll(secret, '[redacted]');
      throw new Error(
        `${operation} failed (HTTP ${response.status}): ${summary.replace(/\s+/g, ' ').trim().slice(0, 300)}`
      );
    }
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    if (path.endsWith(':commit')) return {};
    throw new Error(`${operation}: invalid JSON response (HTTP ${response.status}).`);
  }

  const { id: editId } = await play('POST', '', { body: {} });
  if (typeof editId !== 'string' || !editId.trim())
    throw new Error('Google Play did not return an edit ID.');
  const edit = `/${encodeURIComponent(editId)}`;
  let committed = false;
  try {
    const listed = await play('GET', `${edit}/bundles`);
    /** @type {{ versionCode: number | string }[]} */
    const bundles = listed.bundles ?? [];
    if (!bundles.some((bundle) => Number(bundle.versionCode) === version.versionCode)) {
      return { promoted: false, status: 'not_uploaded', ...version };
    }
    const target = `${edit}/tracks/${encodeURIComponent(track)}`;
    const { releases } = await play('GET', target, { allowNotFound: true });
    const code = String(version.versionCode);
    /** @type {{ status: string, versionCodes?: (string | number)[] }[]} */
    const active = releases ?? [];
    if (
      active.some(
        ({ status, versionCodes }) =>
          status === 'completed' &&
          Array.isArray(versionCodes) &&
          versionCodes.some((versionCode) => String(versionCode) === code)
      )
    ) {
      return { promoted: true, status: 'already_published', ...version };
    }
    let highestCode = version.versionCode;
    for (const { versionCodes } of active) {
      if (!Array.isArray(versionCodes)) continue;
      for (const versionCode of versionCodes) {
        const existingCode = Number(versionCode);
        if (Number.isSafeInteger(existingCode) && existingCode > highestCode) {
          highestCode = existingCode;
        }
      }
    }
    if (highestCode > version.versionCode) {
      throw new Error(
        `Cannot promote Google Play versionCode ${version.versionCode} to ${track}: the track already has newer versionCode ${highestCode}.`
      );
    }
    const release = {
      name: tag,
      versionCodes: [code],
      status: 'completed',
      releaseNotes: [{ language: 'en-US', text: buildReleaseNotesText(tag, repo) }],
    };
    await play('PUT', target, { body: { track, releases: [release] } });
    const result = await play('POST', `${edit}:commit`);
    committed = true;
    return {
      promoted: true,
      status: 'promoted',
      ...version,
      editId: (typeof result.id === 'string' && result.id) || editId,
    };
  } finally {
    if (!committed) await play('DELETE', edit).catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const flags = new Map(args.flatMap((arg, i) => (i % 2 === 0 ? [[arg, args[i + 1]]] : [])));
    const [packageName, tag, track, repo] = ['--package', '--tag', '--track', '--repo'].map(
      (flag) => flags.get(flag)
    );
    if (args.length !== 8 || !packageName || !tag || !track || !repo) {
      throw new Error(
        `Usage: node scripts/android-play-promote.mjs --package <name> --tag <vYYYY.M.N> --track <${PLAY_TRACKS.join('|')}> --repo <owner/repo>`
      );
    }
    const result = await promoteUploadedPlayRelease({
      serviceAccountJson: process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? '',
      packageName,
      tag,
      track,
      repo,
    });
    const { promoted, status, versionCode, versionName } = result;
    process.stdout.write(
      `promoted=${promoted}\nversion_code=${versionCode}\nversion_name=${versionName}\n`
    );
    process.stderr.write(
      `Google Play ${track}: ${status} (${versionName}, versionCode ${versionCode}).\n`
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'Google Play promotion failed.'}\n`
    );
    process.exitCode = 1;
  }
}
