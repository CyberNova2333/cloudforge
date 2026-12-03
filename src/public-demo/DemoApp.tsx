// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  BrowserRouter,
  Link,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MarkGithubIcon, SearchIcon } from '@primer/octicons-react';
import { useTheme } from '../components/shell/ThemeProvider';
import {
  PageHeadProvider,
  useCurrentPageHead,
  usePageHead,
} from '../components/ui/PageHead';
import { Spinner } from '../components/ui/Spinner';
import { RepoLayout } from '../components/repo/RepoLayout';
import { PublicDemoContext, demoText } from '../lib/ui/PublicDemoContext';
import { useDocumentTitle } from '../lib/utils/appName';
import { lang, setLang, t } from '../lib/i18n/i18n';
import { REPOSITORY, sampleFiles, demoRoutes } from './fixtures';
const PublicHome = lazy(() => import('../pages/repo/PublicHome'));
const RepoCode = lazy(() => import('../pages/repo/RepoCode'));
const RepoCommits = lazy(() => import('../pages/repo/RepoCommits'));
const CommitView = lazy(() => import('../pages/repo/CommitView'));
const Pulls = lazy(() => import('../pages/pulls/Pulls'));
const PullView = lazy(() => import('../pages/pulls/PullView'));
const Issues = lazy(() => import('../pages/issues/Issues'));
const IssueView = lazy(() => import('../pages/issues/IssueView'));
const RepoActions = lazy(() => import('../pages/repo/RepoActions'));
const RunView = lazy(() => import('../pages/repo/RunView'));
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: Infinity,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});

const knownPaths = new Set(demoRoutes());

function Unavailable() {
  usePageHead({
    title: demoText('页面不可用', 'Page unavailable'),
    crumbs: [],
  });
  return (
    <section className="panel pad public-demo-empty">
      <h2>
        {demoText(
          '此页面未包含在公开演示中',
          'This page is not included in the public demo'
        )}
      </h2>
      <p>
        {demoText(
          '这里只提供固定样例的只读页面，不提供账户、后台管理、真实 Git 或工作流操作。未知地址不会被当作有效仓库数据。',
          'Only the fixed sample’s read-only views are available. Accounts, administration, real Git and workflow operations are unavailable; an unknown address does not become valid repository data.'
        )}
      </p>
      <Link className="btn" to="/">
        {demoText('返回演示首页', 'Back to the demo')}
      </Link>
    </section>
  );
}
function SelectedRepository() {
  const { owner, repo } = useParams();
  return `${owner}/${repo}` === REPOSITORY ? <RepoLayout /> : <Unavailable />;
}
function DemoFrame() {
  const theme = useTheme(),
    head = useCurrentPageHead(),
    location = useLocation(),
    navigate = useNavigate();
  const scroll = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const matches = search.trim()
    ? Object.keys(sampleFiles).filter((file) =>
        file.toLowerCase().includes(search.toLowerCase().trim())
      )
    : [];
  useDocumentTitle(
    head?.documentTitle ??
      head?.title ??
      demoText('公开只读仓库演示', 'Read-only repository demo')
  );
  useEffect(() => {
    setSearch('');
    scroll.current?.scrollTo({ top: 0 });
    document.getElementById('demo-page-title')?.focus({ preventScroll: true });
  }, [location.pathname]);
  return (
    <div className="public-demo" ref={scroll}>
      <a className="public-demo-skip" href="#demo-main">
        {demoText('跳转到内容', 'Skip to content')}
      </a>
      <header className="public-demo-header">
        <Link className="public-demo-brand" to="/">
          <img src="/cloudforge-mark.svg" width="28" height="28" alt="" />
          <b>CloudForge</b>
          <span className="vis">
            {demoText('公开只读演示', 'Read-only demo')}
          </span>
        </Link>
        <div className="public-demo-search">
          <SearchIcon aria-hidden="true" />
          <input
            id="gsearch"
            type="search"
            value={search}
            autoComplete="off"
            maxLength={200}
            aria-label={demoText('搜索样例文件', 'Search example files')}
            placeholder={demoText('搜索样例文件…', 'Search example files…')}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSearch('');
              if (e.key === 'Enter' && matches[0]) {
                e.preventDefault();
                navigate(`/${REPOSITORY}/blob/main/${matches[0]}`);
              }
            }}
          />
          {search && (
            <ul
              className="public-demo-results"
              aria-label={demoText('搜索结果', 'Search results')}
            >
              {matches.length ? (
                matches.map((file) => (
                  <li key={file}>
                    <Link to={`/${REPOSITORY}/blob/main/${file}`}>{file}</Link>
                  </li>
                ))
              ) : (
                <li role="status">
                  {demoText('没有匹配的样例文件', 'No example file matches')}
                </li>
              )}
            </ul>
          )}
        </div>
        <div className="public-demo-tools">
          <label>
            <span className="sr-only">{t('Language')}</span>
            <select
              aria-label={t('Language')}
              value={lang}
              onChange={(e) => {
                if (e.target.value === 'zh' || e.target.value === 'en')
                  setLang(e.target.value);
              }}
            >
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
          </label>
          <label>
            <span className="sr-only">{demoText('外观', 'Appearance')}</span>
            <select
              aria-label={demoText('外观', 'Appearance')}
              value={theme.mode}
              onChange={(e) => {
                const mode = e.target.value;
                if (mode === 'system' || mode === 'light' || mode === 'dark')
                  theme.setMode(mode);
              }}
            >
              <option value="system">{demoText('跟随系统', 'System')}</option>
              <option value="light">{demoText('浅色', 'Light')}</option>
              <option value="dark">{demoText('深色', 'Dark')}</option>
            </select>
          </label>
          <a
            href={`https://docs.cbnv.me/cloudforge/${lang === 'en' ? 'en/' : ''}`}
            target="_blank"
            rel="noreferrer"
          >
            {demoText('文档', 'Docs')}
          </a>
          <a
            href="https://github.com/CyberNova2333/cloudforge"
            target="_blank"
            rel="noreferrer"
            aria-label={demoText('CloudForge 源码', 'CloudForge source')}
          >
            <MarkGithubIcon size={20} />
          </a>
        </div>
      </header>
      <aside className="public-demo-notice" role="note">
        <b>
          {demoText(
            '固定原创样例 · 无后端连接',
            'Original fixed examples · No backend connection'
          )}
        </b>
        <span>
          {demoText(
            '仓库、人物、提交、讨论与 CI 记录均为虚构样例。不会登录、上传或执行 Git、CI、AI 操作。',
            'Repositories, people, commits, discussions and CI records are fictional examples. No sign-in, upload, Git, CI or AI operation occurs.'
          )}
        </span>
      </aside>
      <main id="demo-main" className="public-demo-main">
        <div className="public-demo-trail">
          <Link to="/">{demoText('所有样例', 'All examples')}</Link>
          <span aria-hidden="true">/</span>
          <h1 id="demo-page-title" tabIndex={-1}>
            {head?.title ?? demoText('公开仓库', 'Public repositories')}
          </h1>
        </div>
        <Suspense fallback={<Spinner />}>
          {knownPaths.has(location.pathname.replace(/\/$/, '') || '/') ? (
            <Outlet />
          ) : (
            <Unavailable />
          )}
        </Suspense>
      </main>
      <footer className="public-demo-footer">
        <span>
          {demoText(
            'CloudForge 真实界面，固定只读数据。',
            'Real CloudForge interface, fixed read-only data.'
          )}
        </span>
        <a href="/licenses/">{demoText('源码与许可', 'Source and licenses')}</a>
      </footer>
    </div>
  );
}
export default function DemoApp() {
  return (
    <PublicDemoContext.Provider value={true}>
      <QueryClientProvider client={queryClient}>
        <PageHeadProvider>
          <BrowserRouter>
            <Routes>
              <Route element={<DemoFrame />}>
                <Route index element={<PublicHome />} />
                <Route path="demo" element={<PublicHome />} />
                <Route path=":owner/:repo" element={<SelectedRepository />}>
                  <Route index element={<RepoCode />} />
                  <Route path="tree/*" element={<RepoCode />} />
                  <Route path="blob/*" element={<RepoCode />} />
                  <Route path="commits/*" element={<RepoCommits />} />
                  <Route path="commit/:sha" element={<CommitView />} />
                  <Route path="pulls" element={<Pulls />} />
                  <Route path="pull/:number" element={<PullView />} />
                  <Route path="pull/:number/:tab" element={<PullView />} />
                  <Route path="issues" element={<Issues />} />
                  <Route path="issues/:number" element={<IssueView />} />
                  <Route path="actions" element={<RepoActions />} />
                  <Route path="actions/runs/:number" element={<RunView />} />
                  <Route
                    path="actions/runs/:number/job/:jobId"
                    element={<RunView />}
                  />
                  <Route path="*" element={<Unavailable />} />
                </Route>
                <Route path="*" element={<Unavailable />} />
              </Route>
            </Routes>
          </BrowserRouter>
        </PageHeadProvider>
      </QueryClientProvider>
    </PublicDemoContext.Provider>
  );
}
