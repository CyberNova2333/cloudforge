// SPDX-License-Identifier: AGPL-3.0-only
// Presentation context only. The public build's isolated transport enforces the read-only capability.
import { createContext, useContext } from 'react';
import { lang } from '../i18n/i18n';
export const PublicDemoContext = createContext(false);
export const usePublicDemo = () => useContext(PublicDemoContext);
export const demoText = (zh: string, en: string) => (lang === 'zh' ? zh : en);
export const demoUnavailable = () =>
  demoText('公开只读演示中不可用', 'Unavailable in the public read-only demo');
