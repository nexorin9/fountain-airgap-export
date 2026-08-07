// SPA entry point: mounts SenderPage (and later ReceiverPage) into the
// document root. Kept minimal so future tasks can introduce routing
// without rewriting the boot path.

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SenderPage } from './sender/SenderPage.js';

const container = document.getElementById('root');
if (!container) throw new Error('root element not found');

const root = createRoot(container);
root.render(
  <StrictMode>
    <SenderPage />
  </StrictMode>,
);