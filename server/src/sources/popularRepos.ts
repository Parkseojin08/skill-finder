import type { AppContext } from '../context.ts';
import type { JobControl } from '../jobs.ts';
import { searchActivity } from '../search/activity.ts';
import { getSettings } from '../settings.ts';
import { pool, sleep } from '../util/limiter.ts';

/**
 * Popular-repo collection: the search's minimum-stars filter (default 5,000) left few results because most
 * candidates come from small repos. This finds well-starred repos that hold skills via GitHub repository
 * search (which, unlike code search, filters by stars) and indexes their skills locally, so local search
 * has plenty of candidates that pass the filter.
 */

/** Repository-search terms; each runs with `stars:>=<minimum>`. Topic and keyword searches cover different repos. */
const QUERIES = [
  'topic:claude-skills',
  'topic:agent-skills',
  'topic:claude-code-skills',
  'topic:claude-code',
  'topic:anthropic-claude',
  '"claude skills"',
  '"agent skills"',
  'claude code skills',
  'SKILL.md in:readme',
];

const STATE_KEY = 'popularRepos';
const RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REPOS = 150;
/** Without a star filter the search would be every repo with a matching topic; keep a floor. */
const MIN_STARS_FLOOR = 1000;

/** Per repo: when it was last checked, its skill count, and the head commit indexed then (so an unchanged repo is not read again). */
type State = { lastRunAt: string | null; repos: Record<string, { checkedAt: string; skills: number; sha?: string }> };

export function popularState(ctx: AppContext): State {
  return ctx.store.getSetting<State>(STATE_KEY) ?? { lastRunAt: null, repos: {} };
}

export async function collectPopularRepos(ctx: AppContext, ctl: JobControl, background: boolean, force: boolean): Promise<void> {
  const minStars = Math.max(MIN_STARS_FLOOR, getSettings(ctx.store).minStars);
  const state = popularState(ctx);

  // 1. find repos (sequential: the search API allows 30 requests a minute)
  const found = new Map<string, number>();
  for (const q of QUERIES) {
    await ctl.checkpoint();
    try {
      // fresh: the point is to find repos that are new since the last run (and to store their current stars)
      for (const r of await ctx.github.searchRepos(`${q} stars:>=${minStars}`, 100, { fresh: true })) found.set(r.repo, Math.max(found.get(r.repo) ?? 0, r.stars));
    } catch (err) {
      ctl.tick(`검색 "${q}": ${String((err as Error).message ?? err).slice(0, 160)}`);
    }
  }
  const now = Date.now();
  const top = [...found]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_REPOS)
    .map(([repo]) => repo);
  // Repos with enough stars that only a lookup or two put into the index (a skills.sh or code-search hit):
  // index them whole once, so their other skills can be found too.
  const known = new Set([...top, ...Object.keys(state.repos)].map((r) => r.toLowerCase()));
  const partial = ctx.store.listReposWithGithubSkills(minStars).filter((r) => !known.has(r.toLowerCase()));
  const due = [...top, ...partial].filter((repo) => force || !state.repos[repo] || now - Date.parse(state.repos[repo].checkedAt) > RECHECK_MS);
  ctl.addTotal(due.length);

  // Saved as repos are read, with the old lastRunAt: an app closed midway used to lose every commit read so far, and
  // the next start (which resumes while lastRunAt is over a day old) read all of them again.
  const save = () => ctx.store.setSetting(STATE_KEY, state);

  // 2. index their skills (yields to searches when running in the background)
  await pool(
    due,
    background ? 3 : 4,
    async (repo) => {
      await ctl.checkpoint();
      while (background && searchActivity.busy() && !ctl.cancelled) await sleep(500);
      try {
        const prev = state.repos[repo];
        const r = await ctx.indexer.indexRepo(repo, { unchangedSince: force ? null : prev?.sha });
        // sha null: a SKILL.md could not be read. Not recorded, so the next run reads the repo again (D#3a25); an
        // entry left behind would also keep it out of the partial list above.
        if (r.sha) state.repos[repo] = { checkedAt: new Date().toISOString(), skills: r.unchanged ? (prev?.skills ?? 0) : r.skills, sha: r.sha };
        else delete state.repos[repo];
        if (!r.unchanged) save(); // an unchanged repo costs one ref lookup to redo: no write of its own
        ctl.tick();
      } catch (err) {
        ctl.tick(`${repo}: ${String((err as Error).message ?? err).slice(0, 200)}`);
      }
    },
    () => ctl.cancelled,
  );
  state.lastRunAt = new Date().toISOString();
  save();
}
