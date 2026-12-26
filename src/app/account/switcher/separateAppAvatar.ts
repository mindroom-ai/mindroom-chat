import type { StoredSession } from '../../matrix/session/sessions';
import { authenticatedAvatarRequest } from '../../avatars/avatarMedia';
import { createMatrixFetchFn } from '../../matrix/client/matrixClientFactory';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { createSessionRequestClient } from '../lifecycle/initMatrix';

const SIZE = 512;

async function squarePng(response: Response): Promise<Uint8Array | undefined> {
  if (!response.ok) return undefined;
  const photo = await createImageBitmap(await response.blob());
  try {
    const side = Math.min(photo.width, photo.height);
    const canvas = document.createElement('canvas');
    canvas.width = SIZE;
    canvas.height = SIZE;
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    context.drawImage(
      photo,
      (photo.width - side) / 2,
      (photo.height - side) / 2,
      side,
      side,
      0,
      0,
      SIZE,
      SIZE
    );
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
    return png ? new Uint8Array(await png.arrayBuffer()) : undefined;
  } finally {
    photo.close();
  }
}

export async function separateAppAvatar(session: StoredSession): Promise<Uint8Array | undefined> {
  try {
    const mx = createSessionRequestClient(session, 4_000);
    const mxc =
      session.lastKnownAvatarUrl ??
      (await mx.getProfileInfo(session.userId, 'avatar_url')).avatar_url;
    const url = mxc && mxcUrlToHttp(mx, mxc, true, SIZE, SIZE, 'crop');
    const request = url && authenticatedAvatarRequest(mx, url);
    if (request) {
      const png = await squarePng(
        await createMatrixFetchFn()(request.url, {
          ...request.init,
          signal: AbortSignal.timeout(4_000),
        })
      );
      if (png) return png;
    }
  } catch {
    // The cached picture is still useful offline or on servers without authenticated thumbnails.
  }
  if (session.lastKnownAvatarDataUrl?.startsWith('data:image/')) {
    return fetch(session.lastKnownAvatarDataUrl)
      .then(squarePng)
      .catch(() => undefined);
  }
  return undefined;
}
