import type { Router } from 'vitepress';

export const STORAGE_KEY_USER_LANG = 'cbnv_user_lang';

/**
 * 检测访客浏览器首选语言。
 * 若首选或支持列表中包含英文（en-XX），返回 'en'；
 * 若包含中文（zh-XX），返回 'zh'；
 * 无法识别（如法文、日文、德文等或其他未知语言）时，按需求严格默认为中文 'zh'。
 */
export function detectBrowserLanguage(): 'en' | 'zh' {
  if (typeof navigator === 'undefined') return 'zh';
  const langs =
    navigator.languages && navigator.languages.length
      ? navigator.languages
      : [navigator.language || (navigator as any).userLanguage || ''];

  for (const lang of langs) {
    if (!lang || typeof lang !== 'string') continue;
    const lower = lang.trim().toLowerCase();
    if (lower.startsWith('en')) return 'en';
    if (lower.startsWith('zh')) return 'zh';
  }
  return 'zh'; // 无法识别时默认为中文
}

/**
 * 判断指定路径是否属于英文语言分区。
 */
export function isEnglishPath(path: string): boolean {
  if (!path) return false;
  return path === '/en' || path === '/en/' || path.startsWith('/en/');
}

function normalizeBase(base: string = '/'): string {
  const clean = base.replace(/^[/\\]+|[/\\]+$/g, '');
  return clean ? '/' + clean + '/' : '/';
}

function projectPath(currentPath: string, base: string): string | null {
  const prefix = normalizeBase(base);
  return currentPath.startsWith(prefix)
    ? '/' + currentPath.slice(prefix.length).replace(/^[/\\]+/, '')
    : null;
}

/** 将同一项目内的中英文路径互换，并保留当前查询和锚点。 */
export function getTargetRedirectUrl(
  targetLang: 'en' | 'zh',
  currentPath: string,
  base: string = '/'
): string | null {
  const relative = projectPath(currentPath, base);
  if (relative === null) return null;
  const english = isEnglishPath(relative);
  let target: string;
  if (targetLang === 'en' && !english) {
    target =
      relative === '/' || relative === '/index.html'
        ? '/en/'
        : '/en/' + relative.replace(/^[/\\]+/, '');
  } else if (targetLang === 'zh' && english) {
    target =
      relative === '/en' || relative === '/en/' || relative === '/en/index.html'
        ? '/'
        : '/' + relative.slice('/en/'.length).replace(/^[/\\]+/, '');
  } else {
    return null;
  }
  const search = typeof window === 'undefined' ? '' : window.location.search;
  const hash = typeof window === 'undefined' ? '' : window.location.hash;
  return normalizeBase(base).slice(0, -1) + target + search + hash;
}

/** 仅中立项目首页按偏好选择语言；显式语言和文档深链始终以 URL 为准。 */
export function checkAndApplyLanguageRedirect(base: string = '/'): boolean {
  if (typeof window === 'undefined') return false;
  if (window.location.pathname !== normalizeBase(base)) {
    syncLanguageOnRoute(window.location.pathname, base);
    return false;
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY_USER_LANG);
    const target =
      saved === 'en' || saved === 'zh' ? saved : detectBrowserLanguage();
    if (saved !== target) localStorage.setItem(STORAGE_KEY_USER_LANG, target);
    const redirect = getTargetRedirectUrl(
      target,
      window.location.pathname,
      base
    );
    if (redirect) {
      const url = new URL(redirect, window.location.href);
      if (url.origin !== window.location.origin) return false;
      window.location.replace(url.href);
      return true;
    }
  } catch {
    // 存储受限时保持当前地址，不推定另一种语言。
  }
  return false;
}

/**
 * 默认语言菜单保留锚点但不带 query。仅为精确对等的语言页面补回 query；
 * 仍交给原路由器及既有异步钩子处理，保持 veto、异常与单次 history 导航。
 */
export function setupLanguageRouteQuery(
  router: Router,
  base: string = '/'
): void {
  if (typeof window === 'undefined') return;
  const previous = router.onBeforeRouteChange;
  router.onBeforeRouteChange = (to) => {
    let corrected: string | null = null;
    try {
      const current = new URL(window.location.href);
      const target = new URL(to, current);
      const relative = projectPath(current.pathname, base);
      if (
        relative !== null &&
        projectPath(target.pathname, base) !== null &&
        current.origin === target.origin &&
        current.search &&
        !target.search
      ) {
        const counterpart = getTargetRedirectUrl(
          isEnglishPath(relative) ? 'zh' : 'en',
          current.pathname,
          base
        );
        if (
          counterpart &&
          target.pathname === new URL(counterpart, current).pathname
        ) {
          target.search = current.search;
          corrected = target.href;
        }
      }
    } catch {
      // 无法解析的目标继续交给既有钩子；不猜测替代地址。
    }
    if (corrected) return router.go(corrected).then(() => false);
    return previous?.call(router, to);
  };
}

let activeListenerCleanup: (() => void) | null = null;
let listenerBase = '/';

/** 仅同源、同项目语言菜单记录偏好；返回清理函数，重复挂载不叠加监听。 */
export function setupLanguageSwitcherListener(base: string = '/'): () => void {
  listenerBase = base;
  if (typeof document === 'undefined') return () => {};
  if (activeListenerCleanup) return activeListenerCleanup;
  const doc = document;
  const onClick = (event: Event) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest('a');
    if (
      !link ||
      !link.closest('.VPNavBarTranslations, .VPNavScreenTranslations')
    )
      return;
    const href = (link.getAttribute('href') || '').trim();
    if (!href || href.startsWith('#')) return;
    try {
      const url = new URL(href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const relative = projectPath(url.pathname, listenerBase);
      if (relative === null) return;
      localStorage.setItem(
        STORAGE_KEY_USER_LANG,
        isEnglishPath(relative) ? 'en' : 'zh'
      );
    } catch {}
  };
  doc.addEventListener('click', onClick, true);
  const cleanup = () => {
    doc.removeEventListener('click', onClick, true);
    if (activeListenerCleanup === cleanup) activeListenerCleanup = null;
  };
  activeListenerCleanup = cleanup;
  return cleanup;
}

/** 去除实际 base 后同步语言；中立首页保留初始化或菜单选择的已有偏好。 */
export function syncLanguageOnRoute(
  currentPath: string,
  base: string = '/'
): void {
  if (typeof window === 'undefined') return;
  const relative = projectPath(currentPath, base);
  if (relative === null || relative === '/') return;
  try {
    const expected = isEnglishPath(relative) ? 'en' : 'zh';
    if (localStorage.getItem(STORAGE_KEY_USER_LANG) !== expected) {
      localStorage.setItem(STORAGE_KEY_USER_LANG, expected);
    }
  } catch {}
}
