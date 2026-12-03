// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
// The public build has no authentication client, credential methods, browser session or account.
import type { CurrentUser } from '../lib/auth/auth';
import { ApiError } from './transport';
const anonymous = Object.freeze({ data: null, isPending: false, error: null });
export function useCurrentUser(): CurrentUser | null {
  return null;
}
export function useSession() {
  return anonymous;
}
export async function signOut(): Promise<never> {
  throw new ApiError('Authentication is unavailable in this public demo.', 405);
}
