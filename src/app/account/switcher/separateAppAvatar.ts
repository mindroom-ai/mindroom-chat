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
    const canvas = document.createElement('canvas');
    canvas.width = SIZE;
    canvas.height = SIZE;
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    const scale = SIZE / Math.min(photo.width, photo.height);
    const width = photo.width * scale;
    const height = photo.height * scale;
    context.drawImage(photo, (SIZE - width) / 2, (SIZE - height) / 2, width, height);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
    return png ? new Uint8Array(await png.arrayBuffer()) : undefined;
  } finally {
    photo.close();
  }
}

export async function separateAppAvatar(session: StoredSession): Promise<Uint8Array | undefined> {
  if (session.lastKnownAvatarUrl)
    try {
      const mx = createSessionRequestClient(session, 4_000);
      const url = mxcUrlToHttp(mx, session.lastKnownAvatarUrl, true, SIZE, SIZE, 'crop');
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
