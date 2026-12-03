// Modified by CyberNova for the CloudForge fork (forked 2026-10-22). Originally Apache-2.0 (see LICENSES/Apache-2.0.txt).
// Modifications by CyberNova are licensed under AGPL-3.0-only with Additional Terms (see LICENSE-ADDITIONAL_TERMS-zh-CN.md; ref: LICENSE-ADDITIONAL_TERMS-en.md).
import { tServer } from '../i18n/i18n';
import { localizeAgents } from '../agents/agentLocale';
import { recentAuthenticationFetch } from '../auth/recentAuthentication';

export class ApiError extends Error {
  status: number;
  body: any;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export async function apiFetch<T>(
  path: string,
  init?: RequestInit & { json?: unknown }
): Promise<T> {
  const headers = new Headers(init?.headers);
  const hasBody = init?.json !== undefined;
  if (hasBody) headers.set('Content-Type', 'application/json');
  const res = await recentAuthenticationFetch(path, {
    ...init,
    credentials: 'include',
    body: hasBody ? JSON.stringify(init!.json) : init?.body,
    headers,
  });
  const isJson = (res.headers.get('content-type') || '').includes(
    'application/json'
  );
  const body = isJson
    ? await res.json().catch(() => null)
    : await res.text().catch(() => null);
  if (!res.ok) {
    const message =
      (body &&
        typeof body === 'object' &&
        'error' in body &&
        String(body.error)) ||
      `Request failed: ${res.status}`;
    throw new ApiError(message, res.status, body);
  }
  // Preset reviewer agents' names and bios arrive in English from their AGENT.md: shown in the interface language.
  return localizeAgents(body) as T;
}

/** A plain-text GET used for Actions logs; retain the original native fetch semantics. */
export async function apiText(path: string): Promise<string> {
  const res = await fetch(path, { credentials: 'include' });
  return res.ok ? res.text() : '';
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const b = e.body;
    if (b?.error?.issues)
      return b.error.issues.map((i: any) => tServer(i.message)).join(', ');
    return tServer(e.message);
  }
  return e instanceof Error ? tServer(e.message) : String(e);
}
