// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
import React from 'react';
import ReactDOM from 'react-dom/client';
import '../index.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import '../styles/index.css';
import 'agent-robot-avatar';
import './public-demo.css';
import { ThemeProvider } from '../components/shell/ThemeProvider';
import { ToastProvider } from '../components/ui/Toast';
import DemoApp from './DemoApp';
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <ToastProvider>
        <DemoApp />
      </ToastProvider>
    </ThemeProvider>
  </React.StrictMode>
);
