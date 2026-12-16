import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import '../../src/app/i18n/i18n';
import { DarkTheme, LightTheme } from '../../src/app/theme/useTheme';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { ImageOverlay } from '../../src/app/messages/content/ImageOverlay';
import { ScreenSize, ScreenSizeProvider } from '../../src/app/lib/hooks/useScreenSize';

const params = new URLSearchParams(window.location.search);
const alt = params.get('alt') ?? 'Test image';
const phone = params.has('phone');
const count = params.has('single') ? 1 : params.has('long') ? 40 : 3;
applyThemeToDom(params.get('theme') === 'dark' ? DarkTheme : LightTheme);

// A 4:3 picture drawn inline, so the viewer needs no homeserver.
const picture = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">',
  params.has('transparent')
    ? '<path d="M80 120h320" stroke="#000" stroke-width="12"/>'
    : '<rect width="800" height="600" fill="#2f6fd6"/>',
  '<circle cx="400" cy="300" r="180" fill="#ffd166"/>',
  '<rect x="80" y="420" width="640" height="100" rx="24" fill="#06d6a0"/>',
  '</svg>',
].join('');
const src = `data:image/svg+xml,${encodeURIComponent(picture)}`;

function Viewer() {
  const [open, setOpen] = useState(true);
  const [index, setIndex] = useState(count > 1 ? 1 : 0);
  return (
    <ScreenSizeProvider value={phone ? ScreenSize.Mobile : ScreenSize.Desktop}>
      <p id="viewer-state">{`${open ? 'open' : 'closed'} ${index}`}</p>
      <ImageOverlay
        src={open ? `${src}#${index}` : undefined}
        alt={alt}
        requestClose={() => setOpen(false)}
        position={{ index, count }}
        onStep={(delta) => setIndex((shown) => Math.min(count - 1, Math.max(0, shown + delta)))}
      />
    </ScreenSizeProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Viewer />);
