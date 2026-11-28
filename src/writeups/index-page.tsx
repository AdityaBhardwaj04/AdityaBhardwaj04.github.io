/**
 * Entry for the standalone /writeups/ hub. The listing is server-rendered at
 * build time (vite-plugins/writeups/templates.ts); this hydrates it in place.
 */
import { StrictMode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import writeups from 'virtual:writeups';
import WriteupBrowser from '../components/writeups/WriteupBrowser';
import './article';

const container = document.getElementById('writeup-browser');
if (container) {
  hydrateRoot(
    container,
    <StrictMode>
      <WriteupBrowser writeups={writeups} headingLevel={2} syncUrl />
    </StrictMode>,
  );
}
