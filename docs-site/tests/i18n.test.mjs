import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as language from '../.vitepress/theme/i18n.ts';

function browser(t, url, saved = null, preferred = ['zh-CN']) {
  const old = new Map(
    ['window', 'navigator', 'localStorage', 'document', 'Element'].map(
      (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]
    )
  );
  const values = new Map(
    saved === null ? [] : [[language.STORAGE_KEY_USER_LANG, saved]]
  );
  const replacements = [],
    clicks = new Set(),
    cleanup = [];
  let current = new URL(url);
  const location = {
    get href() {
      return current.href;
    },
    get origin() {
      return current.origin;
    },
    get pathname() {
      return current.pathname;
    },
    get search() {
      return current.search;
    },
    get hash() {
      return current.hash;
    },
    replace(value) {
      replacements.push(new URL(value, current).href);
    },
  };
  class Element {
    constructor(href, menu = true, hreflang = '') {
      this.href = href;
      this.menu = menu;
      this.hreflang = hreflang;
    }
    closest(selector) {
      return selector === 'a' ? this : this.menu ? this : null;
    }
    getAttribute(name) {
      return name === 'href'
        ? this.href
        : name === 'hreflang'
          ? this.hreflang
          : null;
    }
  }
  const objects = {
    window: { location },
    navigator: { languages: preferred, language: preferred[0] },
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
    document: {
      addEventListener(type, listener) {
        if (type === 'click') clicks.add(listener);
      },
      removeEventListener(type, listener) {
        if (type === 'click') clicks.delete(listener);
      },
    },
    Element,
  };
  for (const [key, value] of Object.entries(objects))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  t.after(() => {
    for (const fn of cleanup) fn?.();
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return {
    values,
    replacements,
    cleanup,
    navigate(to) {
      current = new URL(to, current);
    },
    click(href, menu = true, hreflang = '') {
      for (const listener of clicks)
        listener({ target: new Element(href, menu, hreflang) });
    },
  };
}
for (const base of ['/', '/cloudforge/']) {
  test('明确英文深链优先于中文偏好：' + base, (t) => {
    const state = browser(
      t,
      'https://docs.example' +
        base +
        'en/docs/deployment?from=demo#configuration',
      'zh'
    );
    assert.equal(language.checkAndApplyLanguageRedirect(base), false);
    assert.deepEqual(state.replacements, []);
    assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'en');
  });
  test('明确中文深链优先于英文偏好：' + base, (t) => {
    const state = browser(
      t,
      'https://docs.example' + base + 'docs/deployment?from=demo#configuration',
      'en',
      ['en-US']
    );
    assert.equal(language.checkAndApplyLanguageRedirect(base), false);
    assert.deepEqual(state.replacements, []);
    assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'zh');
  });
  test('中立首页保留偏好，且只在首页自动选择语言：' + base, (t) => {
    const state = browser(
      t,
      'https://docs.example' + base + '?from=demo#start',
      'en'
    );
    language.syncLanguageOnRoute(new URL(window.location.href).pathname, base);
    assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'en');
    assert.equal(language.checkAndApplyLanguageRedirect(base), true);
    assert.deepEqual(state.replacements, [
      'https://docs.example' + base + 'en/?from=demo#start',
    ]);
  });
}
test('首次中立首页选择浏览器语言，未知语言默认中文', (t) => {
  const state = browser(t, 'https://docs.example/cloudforge/', null, ['en-US']);
  assert.equal(language.checkAndApplyLanguageRedirect('/cloudforge/'), true);
  assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'en');
  navigator.languages = ['de-DE'];
  assert.equal(language.detectBrowserLanguage(), 'zh');
});
test('同步与对等路径转换严格限制本项目 base', (t) => {
  const state = browser(
    t,
    'https://docs.example/cloudforge/docs/deployment?source=demo#section',
    'zh'
  );
  language.syncLanguageOnRoute(
    '/cloudforge/en/docs/deployment',
    '/cloudforge/'
  );
  assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'en');
  language.syncLanguageOnRoute('/other/docs/deployment', '/cloudforge/');
  assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'en');
  assert.equal(
    language.getTargetRedirectUrl(
      'en',
      '/other/docs/deployment',
      '/cloudforge/'
    ),
    null
  );
  assert.equal(
    language.getTargetRedirectUrl(
      'en',
      '/cloudforge/docs/deployment',
      '/cloudforge/'
    ),
    '/cloudforge/en/docs/deployment?source=demo#section'
  );
});
test('存储受限不会将明确英文地址转为中文', (t) => {
  const state = browser(
    t,
    'https://docs.example/cloudforge/en/docs/deployment?x=1#section',
    'zh'
  );
  localStorage.getItem = localStorage.setItem = () => {
    throw new Error('fixture storage denied');
  };
  assert.doesNotThrow(() =>
    language.checkAndApplyLanguageRedirect('/cloudforge/')
  );
  assert.deepEqual(state.replacements, []);
});
test('语言菜单只记录同源同项目链接，普通导航与外部链接不更改偏好', (t) => {
  const state = browser(
    t,
    'https://docs.example/cloudforge/docs/deployment',
    'zh'
  );
  state.cleanup.push(language.setupLanguageSwitcherListener('/cloudforge/'));
  state.click('https://outside.example/en/docs/deployment');
  state.click('/other/en/docs/deployment');
  state.click('/cloudforge/en/docs/deployment', false);
  assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'zh');
  state.click('/cloudforge/en/docs/deployment', true);
  assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'en');
  state.click('/cloudforge/docs/deployment', true);
  assert.equal(state.values.get(language.STORAGE_KEY_USER_LANG), 'zh');
});
function routerFixture(state, previous) {
  const history = [];
  const router = {
    onBeforeRouteChange: previous,
    async go(to) {
      const allowed = await this.onBeforeRouteChange?.(to);
      if (allowed !== false) {
        history.push(new URL(to, window.location.href).href);
        state.navigate(to);
      }
    },
  };
  return { router, history };
}
test('语言对等页保留 query/hash，原异步 hook 仅调用一次且只增加一次 history', async (t) => {
  const state = browser(
    t,
    'https://docs.example/cloudforge/docs/deployment?source=demo#configuration'
  );
  const calls = [];
  const { router, history } = routerFixture(state, async function (to) {
    assert.equal(this, router);
    calls.push(to);
  });
  language.setupLanguageRouteQuery(router, '/cloudforge/');
  await router.go('/cloudforge/en/docs/deployment#configuration');
  assert.deepEqual(history, [
    'https://docs.example/cloudforge/en/docs/deployment?source=demo#configuration',
  ]);
  assert.equal(calls.length, 1);
  await router.go('/cloudforge/docs/deployment#configuration');
  assert.equal(
    history[1],
    'https://docs.example/cloudforge/docs/deployment?source=demo#configuration'
  );
});
test('已有异步 veto 仍拒绝修正后的语言导航', async (t) => {
  const state = browser(
    t,
    'https://docs.example/cloudforge/docs/deployment?x=1#h'
  );
  const { router, history } = routerFixture(state, async () => false);
  language.setupLanguageRouteQuery(router, '/cloudforge/');
  await router.go('/cloudforge/en/docs/deployment#h');
  assert.deepEqual(history, []);
});
test('已有异步错误继续向调用者传播', async (t) => {
  const state = browser(
    t,
    'https://docs.example/cloudforge/docs/deployment?x=1#h'
  );
  const failure = new Error('fixture previous hook failure');
  const { router, history } = routerFixture(state, async () => {
    throw failure;
  });
  language.setupLanguageRouteQuery(router, '/cloudforge/');
  await assert.rejects(
    router.go('/cloudforge/en/docs/deployment#h'),
    (error) => error === failure
  );
  assert.deepEqual(history, []);
});
test('显式目标 query、非对等页、其他 base 和外链均交回原路由', async (t) => {
  const state = browser(
    t,
    'https://docs.example/cloudforge/docs/deployment?x=1#h'
  );
  const calls = [];
  const { router } = routerFixture(state, async (to) => {
    calls.push(to);
    return false;
  });
  language.setupLanguageRouteQuery(router, '/cloudforge/');
  for (const to of [
    '/cloudforge/en/docs/deployment?explicit=1#h',
    '/cloudforge/en/docs/configuration#h',
    '/other/en/docs/deployment#h',
    'https://outside.example/cloudforge/en/docs/deployment#h',
  ])
    await router.go(to);
  assert.deepEqual(calls, [
    '/cloudforge/en/docs/deployment?explicit=1#h',
    '/cloudforge/en/docs/configuration#h',
    '/other/en/docs/deployment#h',
    'https://outside.example/cloudforge/en/docs/deployment#h',
  ]);
});
