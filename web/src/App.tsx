import { useCallback, useEffect, useRef, useState } from 'react';
import { FavoritesPage } from './pages/FavoritesPage.tsx';
import { InstalledPage } from './pages/InstalledPage.tsx';
import { MarketplacesPage } from './pages/MarketplacesPage.tsx';
import { RecommendPage } from './pages/RecommendPage.tsx';
import { SearchPage, searchUrl } from './pages/SearchPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SkillPage } from './pages/SkillPage.tsx';
import { skillHref } from './components/ResultCard.tsx';
import { ActivityIndicator } from './components/ActivityIndicator.tsx';
import { apiGet } from './api.ts';
import { useNotices } from './notices.ts';
import type { Health, OpenedFrom, ResultItem } from './types.ts';
import { t } from './i18n.ts';

type Path = '/' | '/recommend' | '/skill' | '/installed' | '/marketplaces' | '/settings' | '/favorites';
/**
 * `project`: the folder chosen on the screen a skill page was opened from (README 추천, 설치됨), so its install panel
 * starts at that project (peer request 2026-11-04); it rides in the address (`&project=`) for new tabs and reloads.
 */
type Route = { path: Path; skillId: string | null; project: string | null };

/** `short`: the label on a phone-width window, where the five did not fit (review 2026-11-02). */
const NAV: Array<{ path: Path; label: string; short?: string }> = [
  { path: '/', label: t('검색') },
  { path: '/recommend', label: t('README 추천'), short: t('추천') },
  { path: '/installed', label: t('설치됨') },
  { path: '/favorites', label: t('즐겨찾기'), short: '★' },
  { path: '/marketplaces', label: t('마켓플레이스'), short: t('마켓') },
  { path: '/settings', label: t('설정') },
];
const PATHS: Path[] = ['/', '/recommend', '/skill', '/installed', '/marketplaces', '/settings', '/favorites'];

function readRoute(): Route {
  const p = window.location.pathname as Path;
  const path = PATHS.includes(p) ? p : '/';
  const q = new URLSearchParams(window.location.search);
  const skillId = path === '/skill' ? q.get('id') : null;
  const project = path === '/skill' ? q.get('project') || null : null;
  return path === '/skill' && !skillId ? { path: '/', skillId: null, project: null } : { path, skillId, project };
}

/** Where in a search a skill page opened in a new tab came from (ResultCard skillHref puts it in the link). */
function fromQuery(): OpenedFrom | undefined {
  const q = new URLSearchParams(window.location.search);
  const sid = q.get('sid');
  if (!sid) return undefined;
  return { sid, pos: Number(q.get('pos')) || 0, page: Number(q.get('page')) || 0, provisional: q.get('prov') === '1' };
}

/** The map without `id` (the same map when it has none, so nothing redraws). */
function without<V>(m: Map<string, V>, id: string): Map<string, V> {
  if (!m.has(id)) return m;
  const next = new Map(m);
  next.delete(id);
  return next;
}

const BACK_LABEL: Partial<Record<Path, string>> = { '/': t('검색 결과로'), '/recommend': t('README 추천으로'), '/installed': t('설치됨으로'), '/marketplaces': t('마켓플레이스로'), '/settings': t('설정으로'), '/favorites': t('즐겨찾기로') };

export function App() {
  const [route, setRoute] = useState<Route>(readRoute);
  // Result cards carry the per-search score (R, P); the skill page shows it when opened from a result.
  const [opened, setOpened] = useState<Map<string, ResultItem>>(new Map());
  const [lastQuery, setLastQuery] = useState('');
  const notices = useNotices();
  // A newer release on the download page (installed app only): said in the menu bar on every screen, not only
  // before the first search (project review 2026-11-02). The server looks every 6 hours; this asks it every 30 min.
  const [update, setUpdate] = useState<Health['update']>(null);
  useEffect(() => {
    const check = () =>
      apiGet<Health>('/health')
        .then((h) => setUpdate(h.update))
        .catch(() => {});
    check();
    const timer = setInterval(check, 30 * 60 * 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(readRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const go = useCallback((path: Path, skillId: string | null = null, project?: string | null) => {
    const url = skillId ? skillHref(skillId, undefined, project) : path === '/' ? searchUrl() : path;
    window.history.pushState(null, '', url);
    setRoute({ path, skillId, project: (skillId && project) || null });
    window.scrollTo(0, 0);
  }, []);

  // Each screen gets its own tab title, and moving between screens puts the keyboard focus on the new screen's
  // heading; coming back to a list puts it on the card that was opened (UI debate 2-10).
  const lastOpened = useRef<string | null>(null);
  const firstRoute = useRef(true);
  useEffect(() => {
    const label = NAV.find((n) => n.path === route.path)?.label;
    if (route.path !== '/skill') document.title = route.path === '/' || !label ? 'Skill Finder' : `${label} · Skill Finder`;
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    // after the new screen has rendered (a timer, not a frame: frames pause in a background tab)
    const timer = setTimeout(() => {
      const visible = (el: Element) => (el as HTMLElement).offsetParent !== null;
      const card =
        (route.path === '/' || route.path === '/recommend') && lastOpened.current
          ? [...document.querySelectorAll<HTMLElement>('main a.card-link')].find((a) => visible(a) && a.dataset.id === lastOpened.current)
          : undefined;
      const heading = [...document.querySelectorAll<HTMLElement>('main h1')].find(visible);
      const target = card ?? heading;
      if (!target) return;
      if (target === heading) target.tabIndex = -1;
      target.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [route]);

  // and where in its search it was, for the local search log
  // A skill page opened in a new tab from a result carries where it was in the search (skillHref); it is read once
  // and taken out of the address, so a reload or a copied link does not log the view again.
  const [openedFrom, setOpenedFrom] = useState<Map<string, OpenedFrom>>(() => {
    const from = fromQuery();
    const { skillId, project } = readRoute();
    if (!from || !skillId) return new Map();
    window.history.replaceState(null, '', skillHref(skillId, undefined, project));
    return new Map([[skillId, from]]);
  });
  const openSkill = useCallback(
    (item: ResultItem, from?: OpenedFrom, project?: string) => {
      lastOpened.current = item.id;
      setOpened((m) => new Map(m).set(item.id, item));
      setOpenedFrom((m) => {
        const next = new Map(m);
        if (from) next.set(item.id, from);
        else next.delete(item.id);
        return next;
      });
      go('/skill', item.id, project);
    },
    [go],
  );
  /**
   * A skill opened by its id alone (a repo card's skill, one in the same plugin, a similar one, an installed one): no
   * result of the current search stands behind it, so what an earlier openSkill kept for it (that search's score, its
   * place in that search for the log) is dropped. The focus target back on the results is the caller's to set.
   */
  const openById = useCallback(
    (id: string, project?: string | null) => {
      setOpened((m) => without(m, id));
      setOpenedFrom((m) => without(m, id));
      go('/skill', id, project);
    },
    [go],
  );

  // The skill page belongs to whichever screen it was opened from (search, README, installed, ...): the menu shows
  // that screen and the back button names it (project review 2026-11-02).
  const [listPath, setListPath] = useState<Path>('/');
  useEffect(() => {
    if (route.path !== '/skill') setListPath(route.path);
  }, [route.path]);
  const navActive = route.path === '/skill' ? listPath : route.path;

  return (
    <div className="app">
      {/* the first stop of the Tab key on every screen: past the menu, to the screen itself (WCAG 2.4.1) */}
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          // by script: following #main would put the fragment into the address the screens keep their state in,
          // and the browser would scroll the screen's title under the menu bar, which stays at the top
          e.preventDefault();
          document.getElementById('main')?.focus({ preventScroll: true });
          window.scrollTo(0, 0);
        }}
      >
        {t('본문으로 건너뛰기')}
      </a>
      <header className="topbar">
        <a
          className="brand"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            go('/');
          }}
        >
          <span className="brand-mark" aria-hidden>
            &gt;_
          </span>
          skill-finder
          <span className="caret" aria-hidden />
        </a>
        <nav>
          {NAV.map((r) => (
            <a
              key={r.path}
              href={r.path}
              className={navActive === r.path ? 'active' : ''}
              aria-current={navActive === r.path ? 'page' : undefined}
              // narrow screens hide the long label; the link keeps its full name for screen readers
              aria-label={r.short ? r.label : undefined}
              onClick={(e) => {
                e.preventDefault();
                go(r.path);
              }}
            >
              {r.short ? (
                <>
                  <span className="nav-long">{r.label}</span>
                  <span className="nav-short" aria-hidden="true">
                    {r.short}
                  </span>
                </>
              ) : (
                r.label
              )}
              {/* changes to installed skills since last seen (F7): read on the Installed screen's changes tab */}
              {r.path === '/installed' && notices.counts.installed > 0 && (
                <span className="status-chip warn" aria-label={t('변화 알림 {0}건', notices.counts.installed)}>
                  {notices.counts.installed}
                </span>
              )}
            </a>
          ))}
        </nav>
        {/* background tasks running, or offline; opens the status at the top of the marketplace screen (F22) */}
        <ActivityIndicator onOpen={() => go('/marketplaces')} />
        {update && (
          // the version's change notes, when they are signed (the server drops unsigned ones)
          <details className="update-badge" role="status">
            <summary title={t('검은 Skill Finder 창을 닫았다가 바탕화면의 Skill Finder로 다시 켜면 자동으로 업데이트됩니다.')}>{t('새 버전 {0} · 다시 켜면 업데이트', update.version)}</summary>
            <div className="update-notes">
              {update.notes?.length ? (
                <ul>
                  {update.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted small">{t('변경 기록이 없습니다.')}</p>
              )}
              <p className="muted small">{t('검은 Skill Finder 창을 닫았다가 바탕화면의 Skill Finder로 다시 켜면 서명을 확인한 뒤 업데이트됩니다.')}</p>
            </div>
          </details>
        )}
      </header>
      <main id="main" tabIndex={-1}>
        {/* Search stays mounted so results survive opening a skill or visiting other pages. */}
        <div hidden={route.path !== '/'}>
          <SearchPage
            onOpen={openSkill}
            onOpenId={(id) => {
              // back on the results, the focus must not jump to a card opened earlier (this skill has no card there)
              lastOpened.current = id;
              openById(id);
            }}
            onQuery={setLastQuery}
          />
        </div>
        <div hidden={route.path !== '/recommend'}>
          <RecommendPage onOpen={openSkill} />
        </div>
        {route.path === '/skill' && route.skillId && (
          <SkillPage
            key={route.skillId}
            id={route.skillId}
            item={opened.get(route.skillId) ?? null}
            query={lastQuery}
            from={openedFrom.get(route.skillId)}
            projectPath={route.project}
            backLabel={BACK_LABEL[listPath] ?? t('뒤로')}
            onOpenSkill={(sid) => openById(sid, route.project)}
            onBack={() => (window.history.length > 1 ? window.history.back() : go(listPath))}
          />
        )}
        {route.path === '/installed' && <InstalledPage onOpenSkill={(id, project) => openById(id, project)} />}
        {route.path === '/marketplaces' && <MarketplacesPage />}
        {route.path === '/settings' && <SettingsPage />}
        {route.path === '/favorites' && <FavoritesPage onOpen={openSkill} onOpenId={(id) => openById(id)} />}
      </main>
    </div>
  );
}
