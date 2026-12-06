import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/plus-jakarta-sans/wght.css';
import './styles/theme.css';
import './styles/app.css';
import { App } from './App';
import { navigate } from './lib/router';
import { SessionProvider } from './lib/session';

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
  // A service worker needs a secure context (HTTPS with a trusted certificate, or localhost).
  if (!window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e: unknown) => {
      console.warn('Service worker registration failed', e);
    });
  });
  // A tapped notification asks an open window to show its page.
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: string; link?: string } | null;
    if (d?.type === 'navigate' && typeof d.link === 'string' && d.link.startsWith('/')) navigate(d.link);
  });
}

registerServiceWorker();

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root');
createRoot(root).render(
  <StrictMode>
    <SessionProvider>
      <App />
    </SessionProvider>
  </StrictMode>,
);
