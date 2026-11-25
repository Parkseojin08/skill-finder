import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createContext } from '../src/bootstrap.ts';
import { TreeIndex } from '../src/discovery/tree.ts';
import { buildSkillRow } from '../src/indexer.ts';
import { Jobs } from '../src/jobs.ts';
import { collectPopularRepos, popularState } from '../src/sources/popularRepos.ts';

function setup() {
  const ctx = createContext({ port: 0, dev: false, dataDir: mkdtempSync(join(tmpdir(), 'sf-pop-')), githubToken: null }, ':memory:');
  const queries: string[] = [];
  const indexed: string[] = [];
  const since: Array<string | null | undefined> = [];
  const heads: Record<string, string> = {};
  ctx.github.searchRepos = async (q) => {
    queries.push(q);
    return q.startsWith('topic:claude-skills')
      ? [
          { repo: 'big/skills', stars: 90000, description: null, topics: [] },
          { repo: 'mid/skills', stars: 7000, description: null, topics: [] },
        ]
      : [{ repo: 'big/skills', stars: 90000, description: null, topics: [] }];
  };
  ctx.indexer.indexRepo = async (repo, opts = {}) => {
    indexed.push(repo);
    since.push(opts.unchangedSince);
    const sha = heads[repo] ?? 'a'.repeat(40);
    if (opts.unchangedSince === sha) return { skills: 0, sha, unchanged: true, removed: 0 };
    return { skills: repo === 'big/skills' ? 12 : 0, sha, unchanged: false, removed: 0 };
  };
  return { ctx, queries, indexed, since, heads };
}

const runJob = (ctx: ReturnType<typeof setup>['ctx'], force = false) =>
  new Promise<void>((resolve, reject) => {
    const jobs = new Jobs();
    const job = jobs.start('collect', 'test', (ctl) => collectPopularRepos(ctx, ctl, false, force));
    const t = setInterval(() => {
      if (job.finishedAt) {
        clearInterval(t);
        job.status === 'done' ? resolve() : reject(new Error(job.errors.join('; ')));
      }
    }, 5);
  });

describe('인기 저장소 수집', () => {
  it('최소 스타 조건으로 저장소를 찾아 스킬을 색인하고, 일주일 안에는 다시 하지 않는다', async () => {
    const { ctx, queries, indexed } = setup();
    await runJob(ctx);
    assert.ok(queries.length > 0 && queries.every((q) => q.endsWith('stars:>=5000')), queries.join(' | '));
    assert.deepEqual(indexed.sort(), ['big/skills', 'mid/skills']);
    const state = popularState(ctx);
    assert.equal(state.repos['big/skills'].skills, 12);
    assert.ok(state.lastRunAt);

    indexed.length = 0;
    await runJob(ctx);
    assert.deepEqual(indexed, [], '최근에 확인한 저장소는 건너뜀');
    await runJob(ctx, true);
    assert.equal(indexed.length, 2, 'force면 다시 확인');
  });

  it('일주일 뒤 다시 볼 때 커밋이 그대로면 읽지 않고 개수를 유지한다', async () => {
    const { ctx, indexed, since, heads } = setup();
    await runJob(ctx);
    const state = popularState(ctx);
    for (const r of Object.values(state.repos)) r.checkedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    ctx.store.setSetting('popularRepos', state);
    heads['mid/skills'] = 'b'.repeat(40); // only mid/skills moved
    indexed.length = 0;
    since.length = 0;
    await runJob(ctx);
    assert.deepEqual(since, ['a'.repeat(40), 'a'.repeat(40)], '지난번 커밋을 넘긴다');
    const after = popularState(ctx);
    assert.equal(after.repos['big/skills'].skills, 12, '그대로면 개수 유지');
    assert.equal(after.repos['mid/skills'].sha, 'b'.repeat(40));
  });

  it('별이 기준 이상인데 한두 개만 색인된 저장소도 통째로 색인한다', async () => {
    const { ctx, indexed } = setup();
    ctx.store.upsertRepo({ full_name: 'Partial/Repo', stars: 8000, pushed_at: null, archived: 0, fork: 0, license: null, default_branch: 'main', etag: null, fetched_at: new Date().toISOString() });
    ctx.store.upsertRepo({ full_name: 'small/repo', stars: 10, pushed_at: null, archived: 0, fork: 0, license: null, default_branch: 'main', etag: null, fetched_at: new Date().toISOString() });
    for (const repo of ['partial/repo', 'small/repo']) {
      ctx.store.upsertSkill(
        buildSkillRow({ repo, sha: '0'.repeat(40), dirPath: 'skills/x', raw: '---\nname: x\ndescription: X.\n---\n', tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null }),
        '',
      );
    }
    await runJob(ctx);
    assert.deepEqual(indexed.sort(), ['Partial/Repo', 'big/skills', 'mid/skills']);
  });

  /** indexRepo answering "a SKILL.md could not be read" (sha null) for `repos` while `on.partial`. */
  function partialFor(ctx: ReturnType<typeof setup>['ctx'], repos: string[]) {
    const on = { partial: true };
    const whole = ctx.indexer.indexRepo;
    ctx.indexer.indexRepo = async (repo, opts = {}) => {
      const r = await whole(repo, opts);
      return on.partial && repos.includes(repo) ? { skills: 3, sha: null, unchanged: false, removed: 0 } : r;
    };
    return on;
  }

  it('SKILL.md를 일부 못 읽은 저장소는 확인한 것으로 적지 않아 다음 실행에서 다시 읽는다 (점검 R1-5)', async () => {
    const { ctx, indexed, since } = setup();
    const on = partialFor(ctx, ['mid/skills']);
    await runJob(ctx);
    const state = popularState(ctx);
    assert.equal(state.repos['mid/skills'], undefined);
    assert.equal(state.repos['big/skills'].sha, 'a'.repeat(40));

    indexed.length = 0;
    since.length = 0;
    on.partial = false;
    await runJob(ctx);
    assert.deepEqual([indexed, since], [['mid/skills'], [undefined]], '못 읽은 저장소만 통째로 다시');
    assert.equal(popularState(ctx).repos['mid/skills'].sha, 'a'.repeat(40));
    indexed.length = 0;
    await runJob(ctx);
    assert.deepEqual(indexed, [], '깨끗이 읽은 뒤에는 일주일 동안 건너뜀');
  });

  it('이미 적혀 있던 저장소도 일부를 못 읽으면 기록을 지워 다음 실행의 대상이 된다 (점검 R1-5)', async () => {
    const { ctx, indexed } = setup();
    await runJob(ctx);
    assert.ok(popularState(ctx).repos['mid/skills']);
    const on = partialFor(ctx, ['mid/skills']);
    await runJob(ctx, true);
    assert.equal(popularState(ctx).repos['mid/skills'], undefined);
    indexed.length = 0;
    on.partial = false;
    await runJob(ctx);
    assert.deepEqual(indexed, ['mid/skills']);
  });

  it('한두 개만 색인돼 있던 저장소도 일부를 못 읽으면 다음 실행에서 다시 대상이다 (점검 R1-5)', async () => {
    const { ctx, indexed } = setup();
    ctx.store.upsertRepo({ full_name: 'Partial/Repo', stars: 8000, pushed_at: null, archived: 0, fork: 0, license: null, default_branch: 'main', etag: null, fetched_at: new Date().toISOString() });
    ctx.store.upsertSkill(
      buildSkillRow({ repo: 'partial/repo', sha: '0'.repeat(40), dirPath: 'skills/x', raw: '---\nname: x\ndescription: X.\n---\n', tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null }),
      '',
    );
    partialFor(ctx, ['Partial/Repo']);
    await runJob(ctx);
    indexed.length = 0;
    await runJob(ctx);
    assert.deepEqual(indexed, ['Partial/Repo']);
  });

  it('저장소를 읽을 때마다 상태를 저장해, 중간에 앱이 꺼져도 읽은 커밋이 남는다 (점검 R1-7)', async () => {
    const { ctx, indexed } = setup();
    const saves: number[] = [];
    const setSetting = ctx.store.setSetting.bind(ctx.store);
    ctx.store.setSetting = (key, value) => {
      if (key === 'popularRepos') saves.push(1);
      setSetting(key, value);
    };
    const whole = ctx.indexer.indexRepo;
    let midway: ReturnType<typeof popularState> | null = null;
    ctx.indexer.indexRepo = async (repo, opts = {}) => {
      if (repo === 'mid/skills') {
        await new Promise((resolve) => setTimeout(resolve, 20));
        midway = popularState(ctx); // what a restart at this moment would find
      }
      return whole(repo, opts);
    };
    await runJob(ctx);
    const seen = midway as ReturnType<typeof popularState> | null;
    assert.equal(seen?.repos['big/skills']?.sha, 'a'.repeat(40), '먼저 끝난 저장소는 이미 저장됨');
    assert.equal(seen?.lastRunAt, null, 'lastRunAt은 끝에서만: 다음 시작이 이어서 한다');
    assert.equal(saves.length, 3, '저장소 2개 + 끝');
    assert.ok(popularState(ctx).lastRunAt);

    // a weekly recheck of unchanged repos writes once, at the end
    const state = popularState(ctx);
    for (const r of Object.values(state.repos)) r.checkedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    setSetting('popularRepos', state);
    saves.length = 0;
    indexed.length = 0;
    await runJob(ctx);
    assert.equal(indexed.length, 2);
    assert.equal(saves.length, 1);
  });
});
