// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
// Static examples never establish a live connection or poll a backend.
import type { ReactNode } from 'react';
export const WATCH_REFETCH_MS = false;
export function LiveUpdates({ children }: { children: ReactNode }) {
  return children;
}
export function useLiveRepo(_owner: string, _repo: string) {}
