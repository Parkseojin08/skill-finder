import { Icon } from '../components/Icon.tsx';
import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { apiGet, streamNdjson } from '../api.ts';
import { ActiveFacets, FacetPanel, facetCount, matchFacets, NO_FACETS, type Facets } from '../components/FacetPanel.tsx';
import { RepoCard } from '../components/RepoCard.tsx';
import { NoResults } from '../components/search/NoResults.tsx';
import { SearchIntro } from '../components/search/SearchIntro.tsx';
import { SuggestInput } from '../components/search/SuggestInput.tsx';
import { focusCardAt, ResultCard, skillHref } from '../components/ResultCard.tsx';
import { TranslationNotice } from '../components/TranslationNotice.tsx';
import { useInstalled } from '../installed.ts';
import { CATEGORY, jobLine, METHOD, RISK_RANK, STAGES, TRUST } from '../labels.ts';
import { fileStem, resultsJson, resultsMarkdown, saveFile } from '../lib/exportList.ts';
import { goInApp } from '../lib/links.ts';
import { readPageSize, savePageSize } from '../lib/prefs.ts';
import { byPopular, foldResults, nameMatches, navigationalWord, repoMainSkill, SORTS, type SortKey } from '../lib/resultOrder.ts';
import { belowLiftedMinimum, BROWSE_PAGE_SIZE, browseAddress, browseFromParams, browseMorePages, browseQuery, hiddenRepoTotal, RUN_FEATURES, sameFacets, toServerFacets, UPDATED_WITHIN, type BrowseList, type BrowseView, type SearchResults, type Suggestion } from '../lib/searchExtras.ts';
import { itemRepo, placeWithoutRepo, useOwnerPrefs } from '../lib/ownerPrefs.ts';
import '../components/search/owner-prefs.css';
import type { Health, Job, OpenedFrom, ResultItem, RiskLevel, SearchEvent, SearchSource, SettingsResponse, SourceKind, SourceProgress } from '../types.ts';
import { serverText, t } from '../i18n.ts';
import { tj } from '../i18nNodes.tsx';


/** Below this many indexed skills the index is probably still being built (first run). */
const FEW_SKILLS = 1000;
const EXAMPLES = ['pull request review', 'extract tables from pdf', 'react performance', 'postgres migration review', 'commit message'];
const SOURCE_LABEL: Record<SourceKind, string> = { marketplace: t('마켓플레이스'), skillssh: 'skills.sh', github: 'GitHub' };
const PROGRESS_LABEL: Record<SearchSource, string> = { local: t('내 PC 색인'), skillssh: 'skills.sh', github: t('GitHub 코드'), repos: t('같은 이름 저장소') };

/** Where each source is while a search runs: "내 PC 색인 120개 0.2초 · skills.sh 확인 중 · …", plus the elapsed time. */
function SourceProgressLine({ progress, startedAt }: { progress: Partial<Record<SearchSource, SourceProgress>>; startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, []);
  const shown = (Object.keys(PROGRESS_LABEL) as SearchSource[]).filter((s) => progress[s] && progress[s].state !== 'skipped');
  const text = (p: SourceProgress) =>
    p.state === 'running' ? t('확인 중') : p.state === 'done' ? t('{0}개 · {1}초', p.count ?? 0, ((p.ms ?? 0) / 1000).toFixed(1)) : p.state === 'timeout' ? t('시간 초과') : t('실패');
  return (
    <p className="source-progress muted small" aria-live="off">
      <span className="mono">{t('{0}초', ((now - startedAt) / 1000).toFixed(1))}</span>
      {shown.map((s) => (
        <span key={s} className={progress[s]!.state === 'running' ? 'pending' : progress[s]!.state === 'done' ? undefined : 'warn-text'}>
          {PROGRESS_LABEL[s]} {text(progress[s]!)}
        </span>
      ))}
    </p>
  );
}

type Status = 'idle' | 'running' | 'done' | 'error';

/** The last finished search in this tab (sessionStorage), so a reload of `/?q=…` needs no new search. */
const SNAPSHOT_KEY = 'skill-finder-last-search';

const SEARCH_LOG_EVENT = 'skill-finder-search-log';
/**
 * The settings page saved the search-log switch. Off: the last query leaves this tab's storage and the address
 * too, as a search made with the log off never puts it there.
 */
export function searchLogChanged(on: boolean): void {
  if (!on) {
    lastSearchAddress = null;
    try {
      sessionStorage.removeItem(SNAPSHOT_KEY);
    } catch {
      // nothing stored
    }
  }
  window.dispatchEvent(new CustomEvent(SEARCH_LOG_EVENT, { detail: on }));
}

/** The address the search page last wrote (query, sort, page, filters), for coming back through the menu. */
let lastSearchAddress: string | null = null;
/**
 * The search page's address: remembered for the "검색" menu, and put in the bar only while this page is the one on
 * screen (it stays mounted while hidden, and a search can end there).
 */
function writeAddress(next: string): void {
  lastSearchAddress = next;
  if (window.location.pathname === '/' && window.location.pathname + window.location.search !== next) window.history.replaceState(window.history.state, '', next);
}

/** Side filters as an address value ("trust.official,category.pdf,license.Apache-2.0") and back. */
const facetParam = (f: Facets) => (Object.keys(f) as Array<keyof Facets>).flatMap((g) => (f[g] ?? []).map((k) => `${g}.${k}`)).join(',');
/** Whether `k` is a value of group `g` (only known values: a hand-edited address must not break the page). */
function knownFacet(g: string, k: string): boolean {
  switch (g) {
    case 'trust':
      return Object.hasOwn(TRUST, k);
    case 'method':
      return Object.hasOwn(METHOD, k);
    case 'category':
      return Object.hasOwn(CATEGORY, k);
    case 'license':
      return /^[A-Za-z0-9._+-]{1,60}$/.test(k);
    case 'run':
      return (RUN_FEATURES as readonly string[]).includes(k);
    case 'updated':
      return (UPDATED_WITHIN as readonly string[]).includes(k);
    case 'owner':
      return /^[a-z0-9-]{1,39}$/.test(k);
    case 'trusted':
      return k === 'trusted';
    default:
      return false;
  }
}
function parseFacets(v: string): Facets {
  const out: Facets = { trust: [], category: [], method: [] };
  for (const part of v.split(',')) {
    // the group ends at the first dot: a license value has its own ("Apache-2.0")
    const at = part.indexOf('.');
    const g = part.slice(0, at) as keyof Facets;
    const k = part.slice(at + 1);
    if (at < 1 || !k || !knownFacet(g, k)) continue;
    const list = (out[g] ??= []);
    if (!list.includes(k) && !(g === 'updated' && list.length)) list.push(k);
  }
  return out;
}

/** What a search was run with beyond the controls above: F19 facets for every candidate, F20 hidden repos shown. */
type SearchExtra = { facets?: Facets | null; showHidden?: boolean };

/** The search page's address with the last query, for the "검색" menu (so the query stays in the address). */
export function searchUrl(): string {
  if (lastSearchAddress) return lastSearchAddress;
  try {
    const q = (JSON.parse(sessionStorage.getItem(SNAPSHOT_KEY) ?? 'null') as { q?: string } | null)?.q;
    return q ? `/?q=${encodeURIComponent(q)}` : '/';
  } catch {
    return '/';
  }
}
type Snapshot = {
  q: string;
  risk: RiskLevel;
  sources: SourceKind[];
  facets?: Facets | null;
  showHidden?: boolean;
  items: ResultItem[];
  final: Extract<SearchEvent, { type: 'results' }>;
  doneInfo: { cached: boolean; elapsedMs: number } | null;
  sid?: string;
  liftedStars: number | null;
};

/** The browse list's heading: what the tile or the picked name was. */
function browseTitle(v: BrowseView): string {
  if (v.section === 'anthropic') return t('Anthropic 공식 컬렉션');
  if (v.section === 'new') return t('이번 주 새로 들어온');
  if (v.section === 'plugins') return t('한 번에 설치되는 묶음(플러그인)');
  if (v.cat) return t('카테고리 · {0}', CATEGORY[v.cat] ?? v.cat);
  if (v.trust) return t('출처 · {0}', TRUST[v.trust].label);
  if (v.marketplace) return t('마켓플레이스 · {0}', v.marketplace);
  if (v.repo) return t('저장소 · {0}', v.repo);
  if (v.owner) return t('만든 곳 · {0}', v.owner);
  return t('둘러보기');
}

/** Searching this word opens the hidden ARASAKA_IN minigame; its code loads only then. */
const GAME_TRIGGER = 'arasaka_in';
const ArasakaGame = lazy(() => import('../game/ArasakaGame.tsx'));

export function SearchPage({
  onOpen,
  onOpenId,
  onQuery,
}: {
  onOpen: (item: ResultItem, from?: OpenedFrom) => void;
  /** A skill that is not among the results (a same-name repo card's other skills): opened by its id. */
  onOpenId: (id: string) => void;
  onQuery: (q: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState<SourceKind[]>(['marketplace', 'skillssh', 'github']);
  const [maxRisk, setMaxRisk] = useState<RiskLevel>('medium');
  const [status, setStatus] = useState<Status>('idle');
  const [stage, setStage] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<Array<{ source: string; message: string; severity?: 'urgent' | 'note' }>>([]);
  const [items, setItems] = useState<ResultItem[]>([]);
  const [provisional, setProvisional] = useState(false);
  const [final, setFinal] = useState<SearchResults | null>(null);
  /** The results on screen are a cached search from before the index changed (B1); the new ones replace them. */
  const [stale, setStale] = useState(false);
  const staleRef = useRef(false);
  const [doneInfo, setDoneInfo] = useState<{ cached: boolean; elapsedMs: number } | null>(null);
  /** This search in the local search log; the cards opened from it point back to it. */
  const [sid, setSid] = useState<string | undefined>(undefined);
  const [progress, setProgress] = useState<Partial<Record<SearchSource, SourceProgress>>>({});
  /** The star minimum this search was run without ("보기"), for the badge on cards below it; null normally. */
  const [liftedStars, setLiftedStars] = useState<number | null>(null);
  /** English query offered for a Korean one (the server sends it first, before any results). */
  const [suggest, setSuggest] = useState<{ query: string; dropped: string[] } | null>(null);
  const [openRepos, setOpenRepos] = useState<Set<string>>(() => new Set());
  const [openNames, setOpenNames] = useState<Set<string>>(() => new Set());
  const [startedAt, setStartedAt] = useState(0);
  const [githubToken, setGithubToken] = useState<boolean | null>(null);
  /** The last search was stopped by hand: "nothing found" would not be true then. */
  const [stopped, setStopped] = useState(false);
  /** Whether the search log is on; when off the query is not put in the address either. */
  const [logOn, setLogOn] = useState(true);
  useEffect(() => {
    const on = (e: Event) => setLogOn((e as CustomEvent<boolean>).detail);
    window.addEventListener(SEARCH_LOG_EVENT, on);
    return () => window.removeEventListener(SEARCH_LOG_EVENT, on);
  }, []);
  /** The conditions the shown results were searched with (the controls may change after), for the snapshot. */
  const searchedWith = useRef<{ risk: RiskLevel; sources: SourceKind[] } & SearchExtra>({ risk: 'medium', sources: [] });
  /** The same, for rendering: the controls above can differ from what the results on screen were searched with. */
  const [searched, setSearched] = useState<{ risk: RiskLevel; sources: SourceKind[] } & SearchExtra>({ risk: 'medium', sources: [] });
  /** F20: hidden repositories (server list); a repo hidden from a card leaves the results on screen at once. */
  const ownerPrefs = useOwnerPrefs();
  const [health, setHealth] = useState<Health | null>(null);
  const [syncJob, setSyncJob] = useState<Job | null>(null);
  const [lastQuery, setLastQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('popular');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(readPageSize);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [gameOpen, setGameOpen] = useState(false);
  // Sidebar filters narrow the current results in the browser; they stay set across searches.
  const [facets, setFacets] = useState<Facets>(NO_FACETS);
  /**
   * Browsing the local index (F17): the tile or picked name the results on screen are for, instead of a query, and
   * how many there are over all pages ("더 불러오기" reads the next 50).
   */
  const [browseView, setBrowseView] = useState<BrowseView | null>(null);
  const [browsePage, setBrowsePage] = useState<{ total: number; page: number; loading: boolean }>({ total: 0, page: 1, loading: false });
  const browseSeq = useRef(0);
  const installedAs = useInstalled();
  const resultsRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const noticesRef = useRef<HTMLDetailsElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Settings and running jobs are read again whenever the search page comes back into view (it stays mounted while
  // hidden): a token added in the settings, or a collection started on the marketplace screen, used to go unseen
  // until a reload (review 2026-11-02).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const readSettings = () =>
      apiGet<SettingsResponse>('/settings')
        .then((s) => {
          setGithubToken(s.githubToken);
          setLogOn(s.settings.searchLog);
        })
        .catch(() => {});
    const poll = async () => {
      try {
        const [h, j] = await Promise.all([apiGet<Health>('/health'), apiGet<{ jobs: Job[] }>('/jobs')]);
        setHealth(h);
        // the popular-repo collection runs on after the sync (about a minute on a first run); show it too
        const active = j.jobs.filter((x) => x.status === 'running' || x.status === 'paused');
        const running = active.find((x) => x.kind === 'sync') ?? active.find((x) => x.kind === 'collect') ?? null;
        setSyncJob(running);
        if (running) timer = setTimeout(poll, 3000);
      } catch {
        timer = setTimeout(poll, 5000);
      }
    };
    const refresh = () => {
      clearTimeout(timer);
      void readSettings();
      void poll();
    };
    // once at start (an observer does not fire while the tab is not drawn), then on each return into view
    refresh();
    let seen = true;
    const watch = new IntersectionObserver(([e]) => {
      if (e?.isIntersecting && !seen) {
        refresh();
        // through the browser's Back the bar shows what this history entry had when the page was left; the page
        // shows one search, so its address (sort, page, filters; a search that ended meanwhile) goes back in
        if (lastSearchAddress) writeAddress(lastSearchAddress);
      }
      seen = !!e?.isIntersecting;
    });
    // the whole page, not the search box: scrolling the results down must not count as leaving
    const page = inputRef.current?.closest('.search-page');
    if (page) watch.observe(page);
    return () => {
      clearTimeout(timer);
      watch.disconnect();
    };
  }, []);

  // "/" jumps to the search box, j / k move between result cards, "?" lists these (unless typing somewhere).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const textInput = el instanceof HTMLInputElement && !['checkbox', 'radio', 'range', 'button', 'submit'].includes(el.type);
      const typing = el && (textInput || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (inputRef.current?.offsetParent === null) return; // search page hidden
      if (document.querySelector('dialog[open], [role="dialog"]')) return; // a dialog has the keyboard
      // with the Korean layout on, j and k arrive as ㅓ and ㅏ: the key's place decides (review 2026-11-02)
      const key = ['/', '?', 'j', 'k'].includes(e.key) ? e.key : ({ KeyJ: 'j', KeyK: 'k' } as Record<string, string>)[e.code] ?? e.key;
      if (e.key === 'Escape') {
        stopRef.current();
      } else if (key === '/') {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      } else if (key === 'j' || key === 'k') {
        const links = [...(resultsRef.current?.parentElement?.querySelectorAll<HTMLElement>('.results a.card-link') ?? [])];
        if (links.length === 0) return;
        e.preventDefault();
        const at = links.indexOf(document.activeElement as HTMLElement);
        const next = at < 0 ? 0 : Math.min(links.length - 1, Math.max(0, at + (key === 'j' ? 1 : -1)));
        links[next].focus();
        links[next].scrollIntoView({ block: 'nearest' });
      } else if (key === '?') {
        e.preventDefault();
        setShortcutsOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The "알림" popover closes on Esc or a click elsewhere, like a menu.
  useEffect(() => {
    const close = (e: Event) => {
      const d = noticesRef.current;
      if (!d?.open) return;
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !d.contains(e.target as Node)) d.open = false;
    };
    window.addEventListener('keydown', close);
    window.addEventListener('pointerdown', close);
    return () => {
      window.removeEventListener('keydown', close);
      window.removeEventListener('pointerdown', close);
    };
  }, []);

  const run = useCallback(
    /**
     * `liftStars`: search once without this star minimum (the setting itself stays). `extra`: the side filters
     * applied to every candidate (F19 "전체에서 다시 찾기") and the hidden repos shown (F20), this search only.
     */
    async (q: string, risk = maxRisk, liftStars: number | null = null, useSources = sources, extra: SearchExtra = {}) => {
      const text = q.trim();
      if (!text) return;
      // hidden minigame (docs/arasaka-game.md): this query opens it instead of searching
      if (text.toLowerCase() === GAME_TRIGGER) {
        setGameOpen(true);
        return;
      }
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      browseSeq.current++;
      setBrowseView(null);
      setStatus('running');
      setStopped(false);
      setStage(null);
      setWarnings([]);
      setItems([]);
      setPage(1);
      setFinal(null);
      setDoneInfo(null);
      setSid(undefined);
      setProgress({});
      setStartedAt(Date.now());
      setLiftedStars(liftStars);
      setSuggest(null);
      setOpenRepos(new Set());
      setOpenNames(new Set());
      setProvisional(false);
      setStale(false);
      staleRef.current = false;
      setLastQuery(text);
      onQuery(text);
      const serverFacets = extra.facets ? toServerFacets(extra.facets) : null;
      const searchExtra: SearchExtra = { facets: serverFacets ? extra.facets : null, showHidden: !!extra.showHidden };
      searchedWith.current = { risk, sources: useSources, ...searchExtra };
      setSearched({ risk, sources: useSources, ...searchExtra });
      // the query goes in the address (UI debate 2-3) without adding a history entry per search
      writeAddress(logOn ? `/?q=${encodeURIComponent(text)}` : '/');
      try {
        await streamNdjson<SearchEvent>(
          '/search',
          {
            query: text,
            filters: {
              sources: useSources,
              maxRisk: risk,
              ...(liftStars != null ? { minStars: 0 } : {}),
              ...(serverFacets ? { facets: serverFacets } : {}),
              ...(extra.showHidden ? { showHidden: true } : {}),
            },
          },
          (e) => {
            if (ac.signal.aborted) return;
            switch (e.type) {
              case 'stage':
                setStage(e.stage);
                break;
              case 'suggest':
                setSuggest({ query: e.query, dropped: e.dropped ?? [] });
                break;
              case 'source':
                setProgress((p) => ({ ...p, [e.source]: { state: e.state, count: e.count, ms: e.ms } }));
                break;
              case 'warning':
                setWarnings((w) => [...w, { source: e.source, message: serverText(e.message), severity: e.severity }]);
                break;
              case 'candidates':
                // the earlier results stay until this search's own results come (no flash of first cards)
                if (staleRef.current) break;
                setItems(e.items);
                setProvisional(true);
                break;
              case 'results': {
                const r = e as SearchResults;
                staleRef.current = !!r.stale;
                setStale(!!r.stale);
                setItems(r.items);
                setProvisional(false);
                setFinal(r);
                break;
              }
              case 'done':
                setDoneInfo({ cached: e.cached, elapsedMs: e.elapsedMs });
                setSid(e.sid);
                setStatus('done');
                break;
            }
          },
          ac.signal,
        );
        setStatus((s) => (s === 'running' ? 'done' : s));
      } catch (err) {
        if (ac.signal.aborted) return;
        setWarnings((w) => [...w, { source: 'client', message: String((err as Error).message ?? err), severity: 'urgent' }]);
        setStatus('error');
      }
    },
    [sources, maxRisk, onQuery, logOn],
  );

  /**
   * Opens a browse view (F17): the same result list, filled from GET /api/browse (local index only, the search's
   * star and risk limits). `more`: the next page appended to the cards on screen; when a repository of those cards
   * was hidden since (the server's list is shorter by them, so its next page would skip as many), the view is read
   * again from its first page instead and replaces them.
   */
  const openBrowse = useCallback(
    async (view: BrowseView, risk = maxRisk, liftStars: number | null = null, more = false, showHidden = false) => {
      const seq = ++browseSeq.current;
      const kept = more && !showHidden ? items.filter((it) => !ownerPrefs.hidden(itemRepo(it))) : items;
      const reread = more && kept.length !== items.length;
      const pages = more ? browseMorePages(items.length, kept.length, browsePage.page) : [1];
      if (!more) {
        abortRef.current?.abort();
        setStatus('running');
        setStopped(false);
        setStage(null);
        setWarnings([]);
        setItems([]);
        setPage(1);
        setFinal(null);
        setDoneInfo(null);
        setSid(undefined);
        setProgress({});
        setSuggest(null);
        setProvisional(false);
        setStale(false);
        staleRef.current = false;
        setLastQuery('');
        setLiftedStars(liftStars);
        setOpenNames(new Set());
        // a repo picked by name is read whole, not folded to its first two cards
        setOpenRepos(view.repo ? new Set([view.repo]) : new Set());
        setBrowseView(view);
        searchedWith.current = { risk, sources, showHidden };
        setSearched({ risk, sources, showHidden });
        writeAddress(`/?${browseAddress(view)}`);
      }
      setBrowsePage((p) => ({ ...p, loading: true }));
      try {
        const answers = await Promise.all(pages.map((p) => apiGet<BrowseList>('/browse', browseQuery(view, p, risk, liftStars != null, showHidden))));
        if (seq !== browseSeq.current) return;
        const r = answers[answers.length - 1];
        // by id: a card is listed once (pages read side by side can overlap if the index changed between them)
        const next = more && !reread ? [...items] : [];
        const ids = new Set(next.map((x) => x.id));
        for (const x of answers.flatMap((a) => a.items)) {
          if (ids.has(x.id)) continue;
          ids.add(x.id);
          next.push(x);
        }
        setItems(next);
        setFinal({
          type: 'results',
          items: next,
          hiddenHighRisk: r.hiddenHighRisk,
          hiddenNoDescription: 0,
          hiddenLowStars: r.hiddenLowStars,
          hiddenUnknownStars: r.hiddenUnknownStars,
          minStars: r.minStars,
          ...(r.hiddenByPrefs ? { hiddenByPrefs: r.hiddenByPrefs } : {}),
        });
        setBrowsePage({ total: r.total, page: r.page, loading: false });
        setStatus('done');
      } catch (err) {
        if (seq !== browseSeq.current) return;
        setBrowsePage((p) => ({ ...p, loading: false }));
        setWarnings((w) => [...w, { source: 'client', message: String((err as Error).message ?? err), severity: 'urgent' }]);
        setStatus(more ? 'done' : 'error');
      }
    },
    [maxRisk, sources, browsePage.page, items, ownerPrefs],
  );

  /** Back to the first screen from a browse view. */
  const closeBrowse = () => {
    browseSeq.current++;
    setBrowseView(null);
    setItems([]);
    setFinal(null);
    setWarnings([]);
    setLiftedStars(null);
    setStatus('idle');
    writeAddress('/');
    inputRef.current?.focus();
  };

  /**
   * The same results again with other limits: a browse view is read again, a search is run again. `extra` keeps
   * what the results on screen were searched with (F19 facets, F20 hidden shown) unless given.
   */
  const again = (risk = maxRisk, liftStars: number | null = null, useSources = sources, extra: SearchExtra = { facets: searched.facets, showHidden: searched.showHidden }) => {
    if (browseView) void openBrowse(browseView, risk, liftStars, false, !!extra.showHidden);
    else void run(lastQuery, risk, liftStars, useSources, extra);
  };

  /** A pick from the search box's suggestions (F16): a name is searched; a repo or owner opens its skills. */
  const pickSuggestion = (s: Suggestion) => {
    setQuery(s.text);
    if (s.kind === 'repo') void openBrowse({ repo: s.text });
    else if (s.kind === 'owner') void openBrowse({ owner: s.text });
    else void run(s.text);
  };

  // A reload in this tab shows the last results again instead of searching (and logging) once more.
  useEffect(() => {
    // a browse view is read again from the local index on reload (its address says which)
    // only a search the server finished (its "done" event): a stopped one, a stale list or a cut stream is searched
    // again on reload, answered from the server's cache (D#6427)
    if (status !== 'done' || !final || !doneInfo || !logOn || browseView) return;
    const snap: Snapshot = { q: lastQuery, ...searchedWith.current, items, final, doneInfo, sid, liftedStars };
    try {
      sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snap));
    } catch {
      // storage full or blocked: a reload searches again
    }
  }, [status, final, items, doneInfo, sid, lastQuery, liftedStars, logOn]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const q = params.get('q')?.trim();
    if (window.location.pathname !== '/') return;
    // whole pages only: a hand-edited "2.5" must not open a page between two
    const pageParam = Number.parseInt(params.get('page') ?? '', 10);
    // `/?cat=testing`, `/?browse=new`, `/?repo=o/r`: the browse view, with its sort, page and side filters
    const view = q ? null : browseFromParams(params, Object.keys(CATEGORY));
    if (view) {
      const sortParam = params.get('sort');
      if (SORTS.some((s) => s.key === sortParam)) setSort(sortParam as SortKey);
      if (params.get('f')) setFacets(parseFacets(params.get('f')!));
      void openBrowse(view).then(() => {
        if (pageParam > 1) setPage(pageParam);
      });
      return;
    }
    if (!q) return;
    let snap: Snapshot | null = null;
    try {
      snap = JSON.parse(sessionStorage.getItem(SNAPSHOT_KEY) ?? 'null') as Snapshot | null;
    } catch {
      snap = null;
    }
    setQuery(q);
    const sortParam = params.get('sort');
    if (SORTS.some((s) => s.key === sortParam)) setSort(sortParam as SortKey);
    if (params.get('f')) setFacets(parseFacets(params.get('f')!));
    if (snap?.q !== q) {
      void run(q);
      // after run's own setPage(1), which runs before its first await: a copied address opens on its page (D#6427)
      if (pageParam > 1) setPage(pageParam);
      return;
    }
    if (pageParam > 1) setPage(pageParam);
    setLastQuery(q);
    onQuery(q);
    setMaxRisk(snap.risk);
    setSources(snap.sources);
    const snapExtra: SearchExtra = { facets: snap.facets ?? null, showHidden: !!snap.showHidden };
    searchedWith.current = { risk: snap.risk, sources: snap.sources, ...snapExtra };
    setSearched({ risk: snap.risk, sources: snap.sources, ...snapExtra });
    setItems(snap.items);
    setFinal(snap.final);
    setDoneInfo(snap.doneInfo);
    setSid(snap.sid);
    setLiftedStars(snap.liftedStars);
    setStatus('done');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on load
  }, []);

  /** Stops a running search: what came so far stays on screen (the server still finishes and caches it). */
  const stopRef = useRef<() => void>(() => {});
  stopRef.current = () => {
    if (status !== 'running') return;
    abortRef.current?.abort();
    browseSeq.current++;
    setProvisional(false);
    setStatus('done');
    setStopped(true);
    setWarnings((w) => [...w, { source: 'client', message: t('검색을 중지했습니다. 지금까지 찾은 결과만 보입니다.'), severity: 'note' }]);
  };

  const toggleSource = (s: SourceKind) => setSources((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));
  // the GitHub box stays ticked underneath while there is no token (it comes back with one), but searches nothing
  const usableSources = sources.filter((s) => !(s === 'github' && githubToken === false));
  // The risk limit above narrows what is on screen at once (project review 2026-11-02: "낮음만" still showed
  // "주의" cards until the next search); a wider limit or other sources need a new search, offered below.
  const riskOk = (it: ResultItem) => RISK_RANK[it.riskLevel] <= RISK_RANK[maxRisk];
  // F20: a repo hidden since these results came (from a card's menu) leaves them at once; the server leaves it out
  // of the next search before the cut. Not when this search shows the hidden ones.
  const hiddenNow = searched.showHidden ? [] : items.filter((it) => ownerPrefs.hidden(itemRepo(it)));
  const live = hiddenNow.length ? items.filter((it) => !hiddenNow.includes(it)) : items;
  const riskHiddenNow = live.filter((it) => !riskOk(it)).length;
  const filtered = live.filter((it) => riskOk(it) && matchFacets(it, facets));
  const conditionsChanged =
    status === 'done' &&
    (RISK_RANK[maxRisk] > RISK_RANK[searched.risk] || sources.length !== searched.sources.length || sources.some((s) => !searched.sources.includes(s)));
  const compare = SORTS.find((s) => s.key === sort)!.compare;
  const word = navigationalWord(lastQuery);
  // Same rule as the server: an exact skill/repo name ("rea") is a lookup, so the skills of that name and that
  // repo's main skill (from all the results, not only the filtered ones) come first by default.
  // Among those name matches popularity alone decides, as on the server (no relevance tier).
  const main = word ? repoMainSkill(items, word) : null;
  const sorted = filtered.sort(
    sort === 'popular' && word
      ? (a, b) => {
          const na = nameMatches(a, word, main);
          const nb = nameMatches(b, word, main);
          return Number(nb) - Number(na) || (na ? byPopular(a, b) : compare(a, b));
        }
      : compare,
  );
  const filtering = facetCount(facets) > 0;
  const showFacets = status !== 'idle' && (items.length > 0 || filtering);
  // F19: the side filters on every candidate, not only the results on screen (a search, not a browse view, which
  // already reads the whole index). Offered while what is picked differs from what the results were searched with.
  const canSearchAll = !browseView && status === 'done' && !!lastQuery && filtering && !sameFacets(facets, searched.facets);
  const searchAll = () => again(maxRisk, liftedStars, sources, { facets, showHidden: searched.showHidden });
  /** The server's counts over all candidates, while the filters are the ones it searched with. */
  const serverCounts = searched.facets && sameFacets(facets, searched.facets) ? final?.facetCounts : undefined;
  // F20: "숨긴 저장소 N개 · 보기": what the server left out plus what was hidden since
  const hiddenByPrefs = (final?.hiddenByPrefs ?? 0) + hiddenNow.length;
  const hiddenRepoCount = hiddenRepoTotal(final, new Set(hiddenNow.map((it) => itemRepo(it))).size);
  const changeFacets = (f: Facets) => {
    setFacets(f);
    setPage(1);
  };
  const shown = foldResults(sorted, openRepos, openNames, word, main);
  /** "별 기준 없이" (the toolbar chip, an empty browse view, no results): once without the star minimum. */
  const liftStarsOnce = () => again(maxRisk, final!.minStars!);
  const pageCount = Math.max(1, Math.ceil(shown.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  // Sort, page and side filters ride along with the query in the address (only when the query does: the search
  // log on), so a reload or a copied address shows the same screen (review 2026-11-02).
  useEffect(() => {
    // also while another screen shows (a search can end there): the address is recorded for the "검색" menu, and
    // writeAddress leaves the bar alone then. Not while running: the page count is not known yet (D#6427)
    if (status === 'running') return;
    // a browse view's address names no query, so it is kept with the search log off too
    if (!browseView && (!logOn || !lastQuery)) return;
    const p = browseView ? browseAddress(browseView) : new URLSearchParams({ q: lastQuery });
    if (sort !== 'popular') p.set('sort', sort);
    if (currentPage > 1) p.set('page', String(currentPage));
    const f = facetParam(facets);
    if (f) p.set('f', f);
    writeAddress(`/?${p}`);
  }, [lastQuery, sort, currentPage, facets, logOn, status, browseView]);
  const pageItems = shown.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  /** A result card (by its place on the page) that gets the focus once the page has drawn: the first of a new
   *  page, or the first card an "N개 더" opened (the button itself goes away; review 2026-11-02), which is the next
   *  page's first when the button was under this page's last card. A string is a same-name group folded back by its
   *  "접기", which goes away too: its "N개 더 보기" button takes the focus, on the page of the group's first card.
   *  After a card's repository is hidden from its "…" menu, the card now in its place (the "숨긴 저장소" chip when
   *  no card is left). */
  const focusAt = useRef<number | string | null>(null);
  useEffect(() => {
    if (focusAt.current == null) return;
    const at = focusAt.current;
    focusAt.current = null;
    const root = resultsRef.current?.parentElement;
    if (typeof at === 'string') {
      // compared as data, not put in a selector: a group key ("c:…") would need escaping there
      const fold = [...(root?.querySelectorAll<HTMLElement>('.results [data-fold]') ?? [])].find((b) => b.dataset.fold === at);
      // only a fallback (the "접기" shows the page its button comes back on): the first card of this page
      (fold ?? root?.querySelector<HTMLElement>('.results a.card-link'))?.focus();
      return;
    }
    focusCardAt(root, at);
  });
  const fromOf = (i: number): OpenedFrom => ({ sid, pos: (currentPage - 1) * pageSize + i + 1, page: currentPage, provisional });
  /** Page `p` from its first card, as the pager shows it. */
  const showPage = (p: number) => {
    setPage(p);
    focusAt.current = 0;
    resultsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const goPage = (p: number) => {
    const next = Math.min(Math.max(1, p), pageCount);
    if (next === currentPage) return; // no redraw would take the focus request, and a later one would
    showPage(next);
  };
  /**
   * "N개 더 보기" under the card at `i` of this page: what it opens comes right after that card (foldResults), so under
   * the page's last card it starts the next page, which is shown then (D#be06: the first card opened takes the focus).
   * Not goPage, which stops at the page count from before the opening. The page is set either way: one left above the
   * page count (a narrower risk limit, a hidden repository) would show again once the list grows.
   */
  const unfold = (i: number) => {
    if (i + 1 >= pageSize) showPage(currentPage + 1);
    else {
      setPage(currentPage);
      focusAt.current = i + 1;
    }
  };

  // Warnings that change what the results mean (failures, incomplete results) stay visible;
  // routine notes (no GitHub token, hidden description-less results) fold into the "알림" toggle.
  // the server says which is which; the page's own (connection errors) are urgent
  const isUrgent = (w: { severity?: 'urgent' | 'note' }) => w.severity !== 'note';
  // the Korean-query warning and the English suggestion say one thing: one strip, the warning sentence kept
  const koreanNote = suggest ? warnings.find((w) => w.source === 'query') : undefined;
  const urgent = warnings.filter((w) => isUrgent(w) && w !== koreanNote);
  const minor: Array<{ key: string; node: ReactNode }> = [
    ...warnings.filter((w) => !isUrgent(w)).map((w, i) => ({ key: `w${i}`, node: w.message })),
    ...(final && final.hiddenNoDescription > 0 ? [{ key: 'nodesc', node: t('설명이 없어 판단할 수 없는 결과 {0}개는 숨겼습니다.', final.hiddenNoDescription) }] : []),
    ...(final && (final.hiddenNoMatch ?? 0) > 0
      ? [{ key: 'nomatch', node: t('검색어 단어가 이름·설명에 하나도 없는 결과 {0}개는 숨겼습니다.', final.hiddenNoMatch) }]
      : []),
  ];
  // what the server left out under the limit the results were searched with (not the one picked since)
  const hiddenRisky = final && searched.risk !== 'high' ? final.hiddenHighRisk : 0;
  // "별 N개 미만 M개 숨김 · 보기" (user decision B): searches once without the minimum; the setting stays
  const hiddenLowStars = final && (final.minStars ?? 0) > 0 ? (final.hiddenLowStars ?? 0) : 0;
  const hiddenUnknownStars = final && (final.minStars ?? 0) > 0 ? (final.hiddenUnknownStars ?? 0) : 0;
  // the index or the repo star counts are still being gathered (first run): results are partial
  const gathering = !!syncJob || (health?.skills ?? 0) < FEW_SKILLS;
  /** What the saved list is named after: the query, or the browse view's heading. */
  const exportLabel = browseView ? browseTitle(browseView) : lastQuery;

  return (
    <div className="page search-page">
      {/* headings for screen readers: the search screen had none to jump to (review 2026-11-02) */}
      <h1 className="sr-only">{t('스킬 검색')}</h1>
      {gameOpen &&
        createPortal(
          <Suspense fallback={null}>
            <ArasakaGame
              onClose={() => {
                setGameOpen(false);
                inputRef.current?.focus();
              }}
            />
          </Suspense>,
          document.body,
        )}
      <div className="search-hero">
        <form
          className="search-box"
          onSubmit={(e) => {
            e.preventDefault();
            run(query);
          }}
        >
          <span className="prompt" aria-hidden="true">
            ❯
          </span>
          <SuggestInput
            inputRef={inputRef}
            value={query}
            onChange={setQuery}
            onPick={pickSuggestion}
            placeholder={t('필요한 기능을 영어로 입력하세요')}
            ariaLabel={t('검색어')}
            // Esc leaves the box so j / k work; ↓ goes to the first result (review 2026-11-02: after a search the
            // focus stayed here and "j" was typed into the query). With the suggestion list open it takes them.
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                stopRef.current();
                e.currentTarget.blur();
              } else if (e.key === 'ArrowDown') {
                const first = resultsRef.current?.parentElement?.querySelector<HTMLElement>('.results a.card-link');
                if (first) {
                  e.preventDefault();
                  first.focus();
                  first.scrollIntoView({ block: 'nearest' });
                }
              }
            }}
          />
          <button type="submit" className="primary" disabled={!query.trim() || usableSources.length === 0}>
            {t('검색')}
          </button>
        </form>
        <div className="search-sub">
          <span className="muted small">
            {t('영어로 검색하세요 · 예:')}{' '}
            <button
              type="button"
              className="linkish mono"
              onClick={() => {
                setQuery('extract tables from pdf');
                run('extract tables from pdf');
              }}
            >
              extract tables from pdf
            </button>
          </span>
          <span className="muted small kbd-hint">
            {tj('{0} 검색창으로 이동 · {1} 단축키', <kbd>/</kbd>, <kbd>?</kbd>)}
          </span>
        </div>
        {shortcutsOpen && (
          <p className="shortcut-help muted small" role="note">
            {tj('{0} 검색창 · {1} 다음 결과 · {2} 이전 결과 · {3} 열기 · {4} 이 안내 닫기', <kbd>/</kbd>, <kbd>j</kbd>, <kbd>k</kbd>, <kbd>Enter</kbd>, <kbd>?</kbd>)}
          </p>
        )}
        <div className="filters" role="group" aria-label={t('검색 조건')}>
          {(Object.keys(SOURCE_LABEL) as SourceKind[]).map((s) => (
            // GitHub here is its code search, which needs a token: without one the box did nothing either way
            <label key={s} className="chip" title={s === 'github' && githubToken === false ? t('설정에서 GitHub 토큰을 넣으면 사용됩니다') : undefined}>
              <input
                type="checkbox"
                checked={sources.includes(s) && !(s === 'github' && githubToken === false)}
                disabled={s === 'github' && githubToken === false}
                onChange={() => toggleSource(s)}
              />
              {SOURCE_LABEL[s]}
              {s === 'github' && githubToken === false && (
                <a className="muted small" href="/settings" onClick={(e) => goInApp(e, '/settings')}>
                  {t('(토큰 넣기)')}
                </a>
              )}
            </label>
          ))}
          <label className="select-inline">
            <span className="muted small">{t('위험')}</span>
            <select value={maxRisk} onChange={(e) => setMaxRisk(e.target.value as RiskLevel)} aria-label={t('최대 위험 등급')}>
              <option value="low">{t('낮음만')}</option>
              <option value="medium">{t('주의까지')}</option>
              <option value="high">{t('모두')}</option>
            </select>
          </label>
        </div>
      </div>

      <div role="status">
        {syncJob && (
          <p className="status-line muted small">
            <span className="spinner" aria-hidden="true" /> {t('{0} · 색인 스킬 {1}개', jobLine(syncJob), (health?.skills ?? 0).toLocaleString())}
          </p>
        )}
      </div>

      {status === 'idle' && (
        <SearchIntro
          examples={EXAMPLES}
          onExample={(ex) => {
            setQuery(ex);
            run(ex);
          }}
          onBrowse={(view) => {
            setQuery('');
            void openBrowse(view);
          }}
          health={health}
          githubToken={githubToken}
        />
      )}

      {browseView && status !== 'idle' && (
        <div className="browse-head">
          <button type="button" className="linkish small" onClick={closeBrowse}>
            <Icon name="back" size={14} /> {t('둘러보기로')}
          </button>
          <h2>{browseTitle(browseView)}</h2>
          {status === 'done' && (
            <span className="muted small">
              {t('내 PC 색인에서 {0}개', browsePage.total.toLocaleString())}
              {items.length < browsePage.total && t(' · {0}개 불러옴', items.length)}
            </span>
          )}
        </div>
      )}

      <div className={showFacets ? 'results-layout' : undefined}>
        {showFacets && (
          <FacetPanel
            items={live.filter(riskOk)}
            value={facets}
            onChange={changeFacets}
            more
            serverCounts={serverCounts}
            footer={
              canSearchAll && (
                <button type="button" className="ghost facet-search-all" title={t('사이드 필터는 받은 결과 안에서만 거릅니다. 이 조건을 모든 후보에 먼저 적용해 다시 찾습니다(이번 검색만).')} onClick={searchAll}>
                  {t('이 조건으로 전체에서 다시 찾기')}
                </button>
              )
            }
          />
        )}
        <div className="results-main">
          {status !== 'idle' && (
            <div className="results-toolbar" ref={resultsRef}>
              <div className="toolbar-left" aria-live="polite">
                {status === 'running' && final ? (
                  // results are in; a few slow lookups (huge repos) are still being folded in
                  <span className="status-line">
                    <span>
                      {tj('{0}개 결과', <b>{shown.length}</b>)}
                    </span>
                    <span className="muted small status-line">
                      <span className="spinner" aria-hidden="true" />{t(' 나머지 후보 확인 중')}
                    </span>
                    <button type="button" className="linkish small" onClick={() => stopRef.current()} title="Esc">
                      {t('중지')}
                    </button>
                  </span>
                ) : status === 'running' ? (
                  <span className="status-line">
                    <span className="spinner" aria-hidden="true" /> {t('{0} 중…', stage ? STAGES[stage] : t('검색'))}{' '}
                    <button type="button" className="linkish small" onClick={() => stopRef.current()} title="Esc">
                      {t('중지')}
                    </button>
                  </span>
                ) : status === 'error' ? (
                  <span className="warn-text">
                    {t('검색 실패')}{' '}
                    <button type="button" className="linkish small" onClick={() => again(maxRisk, liftedStars)}>
                      {t('다시 시도')}
                    </button>
                  </span>
                ) : (
                  // one count, the same as the pager's: cards shown; folded copies and filtered-out ones are noted
                  <span>
                    {tj('{0}개 결과', <b>{shown.length}</b>)}
                    {sorted.length > shown.length && <span className="muted small"> · {t('{0}개 접힘', sorted.length - shown.length)}</span>}
                    {filtering && <span className="muted small">{' '}{t('· 필터로 {0}개 뺌', live.length - riskHiddenNow - sorted.length)}</span>}
                    {riskHiddenNow > 0 && <span className="muted small">{' '}{t('· 위험 조건으로 {0}개 뺌', riskHiddenNow)}</span>}
                    {doneInfo && <span className="muted small"> · {doneInfo.cached ? t('저장된 결과') : t('{0}초', (doneInfo.elapsedMs / 1000).toFixed(1))}</span>}
                  </span>
                )}
                <ActiveFacets value={facets} onChange={changeFacets} />
                {canSearchAll && (
                  <button type="button" className="status-chip action" title={t('사이드 필터는 받은 결과 안에서만 거릅니다. 이 조건을 모든 후보에 먼저 적용해 다시 찾습니다(이번 검색만).')} onClick={searchAll}>
                    {t('이 조건으로 전체에서 다시 찾기')}
                  </button>
                )}
                {status === 'done' && !browseView && searched.facets && (
                  <button type="button" className="status-chip action" title={t('사이드 필터를 받은 결과 안에서만 쓰는 보통 검색으로 돌아갑니다')} onClick={() => again(maxRisk, liftedStars, sources, { facets: null, showHidden: searched.showHidden })}>
                    {t('전체 후보에서 거른 결과 · 되돌리기')}
                  </button>
                )}
                {hiddenByPrefs > 0 && !searched.showHidden && (
                  <button
                    type="button"
                    className="status-chip action"
                    // takes the focus when hiding a card's repo left no card (focusAt)
                    data-hidden-repos=""
                    title={t('숨긴 저장소의 결과 {0}개를 뺐습니다. 이번만 숨김 없이 다시 찾습니다(숨긴 목록은 그대로, 설정에서 관리).', hiddenByPrefs)}
                    onClick={() => again(maxRisk, liftedStars, sources, { facets: searched.facets, showHidden: true })}
                  >
                    {hiddenRepoCount > 0 ? t('숨긴 저장소 {0}개 · 보기', hiddenRepoCount) : t('숨긴 저장소의 결과 {0}개 · 보기', hiddenByPrefs)}
                  </button>
                )}
                {status === 'done' && searched.showHidden && (
                  <button type="button" className="status-chip action" title={t('숨긴 저장소를 다시 뺍니다')} onClick={() => again(maxRisk, liftedStars, sources, { facets: searched.facets, showHidden: false })}>
                    {t('숨긴 저장소도 보는 중 · 되돌리기')}
                  </button>
                )}
                {hiddenRisky > 0 && (
                  <button
                    type="button"
                    className="status-chip action"
                    title={t('위험 등급 필터를 \'모두\'로 바꿔 다시 검색합니다')}
                    onClick={() => {
                      setMaxRisk('high');
                      again('high', liftedStars);
                    }}
                  >
                    {/* the server counts everything above the limit searched with: under 낮음만 that includes 주의 */}
                    {searched.risk === 'low' ? t('위험 {0}으로 {1}개 숨김 · 모두 보고 다시 찾기', t('낮음만'), hiddenRisky) : t('위험 높음 {0}개 숨김 · 보기', hiddenRisky)}
                  </button>
                )}
                {status === 'done' && hiddenLowStars + hiddenUnknownStars > 0 && (
                  <button
                    type="button"
                    className="status-chip action"
                    title={t('{0}를 숨겼습니다. 이번 검색만 별 기준 없이 다시 찾습니다(설정은 그대로). 같은 이름 사본은 접히고 결과는 50개까지라, 숨긴 수만큼 늘지는 않습니다.', [hiddenLowStars ? t('별 {0} 미만 {1}개', final!.minStars!.toLocaleString(), hiddenLowStars) : '', hiddenUnknownStars ? t('별 수 모름 {0}개', hiddenUnknownStars) : ''].filter(Boolean).join(' · '))}
                    onClick={liftStarsOnce}
                  >
                    {t('별 기준 없이 다시 찾기 (숨긴 후보 {0}개)', hiddenLowStars + hiddenUnknownStars)}
                  </button>
                )}
                {conditionsChanged && (
                  <button type="button" className="status-chip action" title={t('위쪽 조건이 이 결과를 찾을 때와 다릅니다')} onClick={() => again(maxRisk, liftedStars)}>
                    {t('조건이 바뀌었습니다 · 다시 검색')}
                  </button>
                )}
                {status === 'done' && liftedStars != null && (
                  <button type="button" className="status-chip action" title={t('설정한 최소 스타 수로 다시 검색합니다')} onClick={() => again()}>
                    {t('별 제한 없이 보는 중')}
                    {/* what the lift brought (D#9388): the cards only it lets on screen, those with the "별 N 미만" chip.
                        Not a difference from the cards before it, which later loads, re-runs and opened folds add to. */}
                    {t(' · 새로 보인 결과 {0}개', shown.filter((r) => belowLiftedMinimum(r.item, liftedStars) != null).length)}{t(' · 되돌리기')}
                  </button>
                )}
                {minor.length > 0 && (
                  <details className="notices" ref={noticesRef}>
                    <summary>
                      <Icon name="info" size={14} />{' '}{t('알림 {0}', minor.length)}
                    </summary>
                    <ul>
                      {minor.map((m) => (
                        <li key={m.key}>{m.node}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
              <div className="toolbar-right">
                <TranslationNotice compact />
                {status === 'done' && shown.length > 0 && (
                  // the results as shown (order, filters), all pages, saved in the browser only
                  <details className="export-menu">
                    <summary className="status-chip action">{t('내보내기')}</summary>
                    <div className="export-items">
                      <button type="button" className="ghost" onClick={() => saveFile(`skill-finder-${fileStem(exportLabel)}.json`, resultsJson(exportLabel, shown.map((r) => r.item)), 'application/json')}>
                        {t('JSON으로 저장')}
                      </button>
                      <button type="button" className="ghost" onClick={() => saveFile(`skill-finder-${fileStem(exportLabel)}.md`, resultsMarkdown(exportLabel, shown.map((r) => r.item)), 'text/markdown')}>
                        {t('Markdown으로 저장')}
                      </button>
                      <p className="muted small">{t('보이는 순서·필터 그대로 모든 쪽을 저장합니다. 접힌 같은 이름 결과는 펼친 것만 들어갑니다.')}</p>
                    </div>
                  </details>
                )}
                {items.length > 0 && (
                  <>
                    <select
                      value={sort}
                      onChange={(e) => {
                        setSort(e.target.value as SortKey);
                        setPage(1);
                      }}
                      aria-label={t('정렬 기준')}
                      title={sort === 'popular' || sort === 'stars' ? t('다운로드 수·스타 수를 모르는 스킬은 뒤로 보냅니다') : undefined}
                    >
                      {SORTS.map((s) => (
                        <option key={s.key} value={s.key}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                    <select
                      value={pageSize}
                      onChange={(e) => {
                        setPageSize(Number(e.target.value));
                        setPage(1);
                        savePageSize(Number(e.target.value));
                      }}
                      aria-label={t('페이지당 개수')}
                    >
                      {[5, 10, 20].map((n) => (
                        <option key={n} value={n}>
                          {t('{0}개씩', n)}
                        </option>
                      ))}
                    </select>
                  </>
                )}
              </div>
            </div>
          )}

          {status === 'running' && Object.keys(progress).length > 0 && <SourceProgressLine progress={progress} startedAt={startedAt} />}

          <div role="status">
            {urgent.map((w, i) => (
              <div key={i} className="warn-strip">
                <Icon name="alert" size={15} /> <span>{w.message}</span>
              </div>
            ))}
            {final?.broadQuery && (
              <div className="warn-strip">
                <Icon name="info" size={15} />{' '}
                <span>
                  {tj('{0}은(는) 너무 일반적인 단어라 결과가 넓어요. 하려는 일을 함께 적어 보세요 (예: create a new skill).', <span className="mono">{lastQuery}</span>)}
                </span>
              </div>
            )}
            {suggest && (
              // user decision E: offered, never applied by itself (the query stays as typed)
              <div className="warn-strip">
                <Icon name="info" size={15} />{' '}
                <span>
                  {t('{0}영어로 찾으면 결과가 더 많아요', koreanNote ? t('스킬 설명이 대부분 영어라 한국어 검색어는 결과가 적거나 부정확합니다. ') : '')}
                  {suggest.dropped.length > 0 && <span className="muted">{' '}{t('(번역 못 한 단어: {0})', suggest.dropped.join(', '))}</span>}.
                </span>
                <button
                  type="button"
                  className="status-chip action"
                  onClick={() => {
                    setQuery(suggest.query);
                    run(suggest.query);
                  }}
                >
                  {tj('{0}로 찾기', <span className="mono">{suggest.query}</span>)}
                </button>
              </div>
            )}
            {status === 'done' && !stale && final?.spelling && (
              // user decision 6: two swapped letters, offered as a button only (the query stays as typed)
              <div className="warn-strip">
                <Icon name="info" size={15} /> <span>{t('검색어에 철자가 바뀐 단어가 있는 것 같아요.')}</span>
                <button
                  type="button"
                  className="status-chip action"
                  onClick={() => {
                    setQuery(final.spelling!.query);
                    run(final.spelling!.query);
                  }}
                >
                  {tj('{0}로 찾기', <span className="mono">{final.spelling.query}</span>)}
                </button>
              </div>
            )}
          </div>

          {!stale && (final?.aliases?.length ?? 0) > 0 && (
            // user decision 5: the query on screen stays as typed; this says what was searched along with it
            <p className="muted small">
              {final!.aliases!.map((a) => (
                <span key={a.from}>
                  {tj('{0} → {1}도 함께 찾음', <span className="mono">{a.from}</span>, <span className="mono">{a.to.join(', ')}</span>)}{' '}
                </span>
              ))}
            </p>
          )}
          {stale && status === 'running' && (
            <p className="muted small">
              <span className="spinner" aria-hidden="true" /> {t('이전 결과 · 갱신 중')}
            </p>
          )}
          {provisional && items.length > 0 && <p className="muted small">{t('임시 결과입니다. 후보 확인이 끝나면 갱신됩니다.')}</p>}

          {currentPage === 1 && (final?.repos?.length ?? 0) > 0 && (
            <div className="repo-results" aria-label={t('이름이 같은 GitHub 저장소')}>
              {final!.repos!.map((r) => (
                <RepoCard
                  key={r.repo}
                  // the risk limit above applies to a repo's skills (and what its 설치 button installs) too
                  repo={{ ...r, skills: r.skills.filter((s) => RISK_RANK[s.riskLevel] <= RISK_RANK[maxRisk]) }}
                  // the card lists the repo's skills whatever the results hold (filters, copies, the cut to 50)
                  onOpenSkill={(id) => {
                    const item = items.find((x) => x.id === id);
                    if (item) onOpen(item);
                    else onOpenId(id);
                  }}
                />
              ))}
            </div>
          )}

          {items.length > 0 && <h2 className="sr-only">{t('검색 결과')}</h2>}
          <div className="results">
            {pageItems.map(({ item: it, more, same, copyOf }, i) => (
              <Fragment key={it.id}>
                <div className={copyOf ? 'copy-row' : undefined}>
                  <ResultCard
                    item={it}
                    position={i}
                    provisional={provisional}
                    belowMinStars={belowLiftedMinimum(it, liftedStars)}
                    href={skillHref(it.id, fromOf(i))}
                    installed={installedAs(it)}
                    onSelect={() => onOpen(it, fromOf(i))}
                    // its repo's cards leave at once (hiddenNow): the focus goes to the card that takes its place,
                    // counted without the same repo's cards above it on this page
                    onRepoHidden={
                      searched.showHidden
                        ? undefined
                        : () => {
                            focusAt.current = placeWithoutRepo(pageItems.map((r) => itemRepo(r.item)), i);
                          }
                    }
                  />
                </div>
                {copyOf?.last && (
                  <button
                    type="button"
                    className="linkish small fold-more"
                    onClick={() => {
                      // the group's first card is the row before its first copy, and the rows before it stay put:
                      // its "N개 더 보기" comes back on that card's page, which may be the one before this
                      setPage(Math.floor((shown.findIndex((r) => r.copyOf?.key === copyOf.key) - 1) / pageSize) + 1);
                      focusAt.current = copyOf.key;
                      setOpenNames((s) => {
                        const next = new Set(s);
                        next.delete(copyOf.key);
                        return next;
                      });
                    }}
                  >
                    {tj('같은 이름 {0} 접기', <span className="mono">{it.name}</span>)}
                  </button>
                )}
                {same && (
                  <button
                    type="button"
                    className="linkish small fold-more"
                    data-fold={same.key}
                    onClick={() => {
                      unfold(i);
                      setOpenNames((s) => new Set(s).add(same.key));
                    }}
                  >
                    {same.key.startsWith('c:')
                      ? tj('같은 계열 {0} {1}개 더 보기', <span className="mono">{it.name}</span>, same.count)
                      : tj('같은 이름 {0} {1}개 더 보기', <span className="mono">{it.name}</span>, same.count)}
                    {same.renamed ? t(' · 이름 다른 사본 {0}개 포함', same.renamed) : null}
                    {same.riskier && <span className="warn-text">{t(' · 위험 주의 포함')}</span>}
                  </button>
                )}
                {more && (
                  <button
                    type="button"
                    className="linkish small fold-more"
                    onClick={() => {
                      unfold(i);
                      setOpenRepos((s) => new Set(s).add(more.repo));
                    }}
                  >
                    {tj('{0}에서 {1}개 더 보기', <span className="mono">{more.repo}</span>, more.count)}
                  </button>
                )}
              </Fragment>
            ))}
            {status === 'done' && items.length === 0 && stopped && (
              <p className="empty">
                {t('검색을 중지했습니다. 그때까지 찾은 결과가 없습니다.')}{' '}
                <button type="button" className="linkish" onClick={() => again()}>
                  {t('다시 찾기')}
                </button>
              </p>
            )}
            {status === 'done' && items.length === 0 && !stopped && browseView && (
              <p className="empty">
                {t('여기에 보일 스킬이 없습니다.')}{' '}
                {hiddenLowStars + hiddenUnknownStars > 0 && (
                  <button type="button" className="linkish" onClick={liftStarsOnce}>
                    {t('별 기준 없이 보기 ({0}개)', hiddenLowStars + hiddenUnknownStars)}
                  </button>
                )}
              </p>
            )}
            {status === 'done' && items.length === 0 && !stopped && !browseView && (
              <NoResults
                hiddenUnknownStars={hiddenUnknownStars}
                hiddenLowStars={hiddenLowStars}
                gathering={gathering}
                hasToken={!!health?.githubToken}
                sourcesOff={3 - sources.length}
                // the limit riskHidden was counted under, not one picked since
                maxRisk={searched.risk}
                minStars={final?.minStars ?? 0}
                riskHidden={final?.hiddenHighRisk ?? 0}
                starsHidden={hiddenLowStars + hiddenUnknownStars}
                onAllSources={() => {
                  const all: SourceKind[] = ['marketplace', 'skillssh', 'github'];
                  setSources(all);
                  again(maxRisk, liftedStars, all);
                }}
                onAllRisk={() => {
                  setMaxRisk('high');
                  again('high', liftedStars);
                }}
                onLiftStars={liftStarsOnce}
              />
            )}
            {items.length > 0 && sorted.length === 0 && (
              <p className="empty">
                {/* every result's repo was hidden from a card's menu: no filter to blame, the toolbar chip shows them */}
                {live.length === 0
                  ? t('숨긴 스킬만 있습니다. 위의 칩을 눌러 보이게 하세요.')
                  : riskHiddenNow > 0
                    ? t('지금 위험 조건과 필터에 맞는 결과가 없습니다.')
                    : t('선택한 필터에 맞는 결과가 없습니다.')}{' '}
                {riskHiddenNow > 0 && (
                  <button type="button" className="linkish" onClick={() => setMaxRisk(searched.risk)}>
                    {t('위험 조건 되돌리기')}
                  </button>
                )}
                {riskHiddenNow > 0 && filtering && ' · '}
                {filtering && live.length > 0 && (
                  <button type="button" className="linkish" onClick={() => changeFacets(NO_FACETS)}>
                    {t('필터 초기화')}
                  </button>
                )}
              </p>
            )}
          </div>

          {pageCount > 1 && (
            <nav className="pager" aria-label={t('검색 결과 페이지')}>
              <button type="button" className="ghost" onClick={() => goPage(currentPage - 1)} disabled={currentPage === 1} aria-label={t('이전 페이지')}>
                <Icon name="back" size={15} />
              </button>
              {Array.from({ length: pageCount }, (_, i) => i + 1).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={p === currentPage ? 'page-num active' : 'page-num'}
                  aria-current={p === currentPage ? 'page' : undefined}
                  onClick={() => goPage(p)}
                >
                  {p}
                </button>
              ))}
              <button type="button" className="ghost" onClick={() => goPage(currentPage + 1)} disabled={currentPage === pageCount} aria-label={t('다음 페이지')}>
                <Icon name="back" size={15} className="flip" />
              </button>
              <span className="muted small pager-info">
                {(currentPage - 1) * pageSize + 1}–{Math.min(currentPage * pageSize, shown.length)} / {t('{0}개', shown.length)}
              </span>
            </nav>
          )}
          {browseView && status === 'done' && items.length > 0 && items.length < browsePage.total && (
            // the next 50 of the view join the cards (and their pages) on screen
            <div className="browse-more">
              <button type="button" className="ghost" disabled={browsePage.loading} onClick={() => void openBrowse(browseView, searched.risk, liftedStars, true, !!searched.showHidden)}>
                {browsePage.loading ? t('불러오는 중…') : t('{0}개 더 불러오기', Math.min(BROWSE_PAGE_SIZE, browsePage.total - items.length))}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
