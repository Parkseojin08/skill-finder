import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createContext } from '../src/bootstrap.ts';
import { TreeIndex } from '../src/discovery/tree.ts';
import { buildSkillRow } from '../src/indexer.ts';
import { sweepGitWork } from '../src/sources/gitTree.ts';
import { searchSkillsSh } from '../src/sources/skillsSh.ts';
import { runRepoMeta } from '../src/tasks.ts';
import { RateLimitWait, TokenBucket } from '../src/util/limiter.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function ctxWithToken() {
  return createContext({ port: 0, dev: false, dataDir: mkdtempSync(join(tmpdir(), 'sf-gh-')), githubToken: 'test-token' }, ':memory:');
}

function ctxNoToken() {
  return createContext({ port: 0, dev: false, dataDir: mkdtempSync(join(tmpdir(), 'sf-gh-')), githubToken: null }, ':memory:');
}

/** Counts the outermost store transactions (store methods open nested ones of their own). */
function countTransactions(ctx: ReturnType<typeof ctxWithToken>) {
  const real = ctx.store.transaction.bind(ctx.store);
  const seen = { outer: 0 };
  let depth = 0;
  ctx.store.transaction = ((fn: () => unknown) => {
    if (depth++ === 0) seen.outer++;
    try {
      return real(fn);
    } finally {
      depth--;
    }
  }) as typeof ctx.store.transaction;
  return seen;
}

/** A fake GitHub that answers code search with one SKILL.md and counts the calls. */
function fakeCodeSearch(opts: { incomplete?: boolean; remaining?: string; status?: number } = {}) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(String(url));
    const body = { incomplete_results: opts.incomplete ?? false, items: [{ path: 'skills/x/SKILL.md', html_url: 'https://github.com/a/b', repository: { full_name: 'a/b' } }] };
    return new Response(JSON.stringify(body), {
      status: opts.status ?? 200,
      headers: { 'x-ratelimit-resource': 'code_search', 'x-ratelimit-remaining': opts.remaining ?? '9', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 60) },
    });
  }) as typeof fetch;
  return calls;
}

describe('저장소 별 정보 묶음 갱신 (2단계)', () => {
  it('한 번의 GraphQL 호출로 저장하고, 없는 저장소는 "모름"으로 기억하고, 다른 오류는 건드리지 않는다', async () => {
    const ctx = ctxWithToken();
    ctx.store.upsertRepo({ full_name: 'Big/Skills', stars: 10, pushed_at: null, archived: 0, fork: 0, license: null, default_branch: 'main', etag: 'e1', fetched_at: '2026-01-01T00:00:00.000Z' });
    const bodies: Array<{ query: string; variables: Record<string, string> }> = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          data: { r0: { stargazerCount: 42000, pushedAt: '2026-10-01T00:00:00Z', isArchived: false, isFork: false, licenseInfo: { spdxId: 'MIT' }, defaultBranchRef: { name: 'main' } }, r1: null, r2: null, r3: null },
          errors: [{ type: 'NOT_FOUND', path: ['r1'] }, { type: 'FORBIDDEN', path: ['r2'] }, { type: 'NOT_FOUND', path: ['r3'] }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    ctx.store.upsertRepo({ full_name: 'known/repo', stars: 7000, pushed_at: null, archived: 0, fork: 0, license: 'MIT', default_branch: 'main', etag: null, fetched_at: '2026-01-01T00:00:00.000Z' });
    const transactions = countTransactions(ctx);
    const stored = await ctx.github.refreshRepoMeta(['big/skills', 'gone/repo', 'secret/repo', 'known/repo', 'not a repo']);
    assert.equal(transactions.outer, 1, '묶음의 쓰기는 한 번에 커밋 (점검 R1-6)');
    assert.equal(bodies.length, 1);
    assert.ok(!bodies[0].query.includes('big'), '저장소 이름은 쿼리 문자열이 아니라 변수로 넘김');
    assert.equal(bodies[0].variables.o0, 'big');
    assert.equal(stored, 3);
    assert.equal(ctx.store.getRepo('known/repo')!.stars, 7000, '알던 별 수는 NOT_FOUND로 지우지 않음');
    const big = ctx.store.getRepo('big/skills')!;
    assert.equal(big.full_name, 'Big/Skills', '기존 행 이름 유지');
    assert.equal(big.stars, 42000);
    assert.equal(big.etag, 'e1');
    const gone = ctx.store.getRepo('gone/repo')!;
    assert.equal(gone.stars, null);
    assert.equal(gone.default_branch, null);
    assert.equal(ctx.store.getRepo('secret/repo'), undefined);
  });

  it('묶음을 쓰다가 실패하면 앞 저장소의 쓰기도 남기지 않는다 (점검 R1-6)', async () => {
    const ctx = ctxWithToken();
    for (const full_name of ['a/one', 'b/two']) ctx.store.upsertRepo({ full_name, stars: 10, pushed_at: null, archived: 0, fork: 0, license: null, default_branch: 'main', etag: null, fetched_at: '2026-01-01T00:00:00.000Z' });
    const g = { stargazerCount: 500, pushedAt: null, isArchived: false, isFork: false, licenseInfo: null, defaultBranchRef: { name: 'main' } };
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: { r0: g, r1: g } }), { status: 200 })) as typeof fetch;
    const setMoved = ctx.store.setRepoMovedTo.bind(ctx.store);
    ctx.store.setRepoMovedTo = (name, to) => {
      if (name === 'b/two') throw new Error('disk full');
      setMoved(name, to);
    };
    await assert.rejects(ctx.github.refreshRepoMeta(['a/one', 'b/two']), /disk full/);
    assert.equal(ctx.store.getRepo('a/one')!.stars, 10);
  });

  it('토큰 없이: 별 수를 알던 저장소가 404가 되면 값은 두고 하루 뒤에 다시 묻는다 (점검 R1-8)', async () => {
    const ctx = ctxNoToken();
    ctx.store.upsertRepo({ full_name: 'was/here', stars: 100, pushed_at: null, archived: 0, fork: 0, license: 'MIT', default_branch: 'main', etag: null, fetched_at: '2026-01-01T00:00:00.000Z' });
    let calls = 0;
    globalThis.fetch = (async () => (calls++, new Response('{"message":"Not Found"}', { status: 404 }))) as typeof fetch;
    // one after the other: calls at the same moment share one request anyway
    const first = await ctx.github.getRepoMeta('was/here');
    const second = await ctx.github.getRepoMeta('was/here');
    assert.equal(calls, 1, '검색마다 같은 404에 호출을 쓰지 않음');
    assert.deepEqual([first?.stars, second?.stars], [100, 100], '알던 별 수는 지우지 않음');
    const row = ctx.store.getRepo('was/here')!;
    assert.ok(row.gone_at);
    assert.ok(Date.now() - Date.parse(row.fetched_at!) < 60_000, row.fetched_at ?? '');
  });

  it('갱신할 저장소 목록은 스킬이 가리키는데 정보가 없거나 오래된 저장소다', () => {
    const ctx = ctxWithToken();
    const add = (repo: string) => {
      const row = buildSkillRow({ repo, sha: 'a'.repeat(40), dirPath: 's', raw: '---\nname: s\ndescription: d\n---\n', tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null });
      ctx.store.upsertSkill(row, '');
    };
    add('a/fresh');
    add('a/old');
    add('a/none');
    const repo = (full_name: string, fetched_at: string) =>
      ctx.store.upsertRepo({ full_name, stars: 1, pushed_at: null, archived: 0, fork: 0, license: null, default_branch: 'main', etag: null, fetched_at });
    repo('A/Fresh', new Date().toISOString());
    repo('a/old', '2026-01-01T00:00:00.000Z');
    const list = ctx.store.listReposToRefresh(new Date(Date.now() - 3_600_000).toISOString(), 100).sort();
    assert.deepEqual(list, ['a/none', 'a/old']);
  });

  /** n skills from n repos, and a GraphQL stand-in: `fail(size)` says whether a query of that many repos gets 502. */
  function manyRepos(n: number, fail: (size: number) => boolean) {
    const ctx = ctxWithToken();
    for (let i = 0; i < n; i++) {
      const row = buildSkillRow({ repo: `o/r${i}`, sha: 'a'.repeat(40), dirPath: 's', raw: '---\nname: s\ndescription: d\n---\n', tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null });
      ctx.store.upsertSkill(row, '');
    }
    const sizes: number[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const size = Object.keys(JSON.parse(String(init.body)).variables).length / 2;
      sizes.push(size);
      if (fail(size)) return new Response('Bad Gateway', { status: 502 });
      const data = Object.fromEntries(Array.from({ length: size }, (_, i) => [`r${i}`, { stargazerCount: 5, pushedAt: null, isArchived: false, isFork: false, licenseInfo: null, defaultBranchRef: { name: 'main' } }]));
      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as typeof fetch;
    return { ctx, sizes };
  }

  it('GitHub가 502로 포기한 묶음은 반씩 나눠 다시 묻고, 다음 묶음도 계속한다', async () => {
    const { ctx, sizes } = manyRepos(150, (size) => size > 50);
    const out = await runRepoMeta(ctx);
    assert.equal(out && out.counts?.stored, 150);
    assert.deepEqual(sizes, [100, 50, 50, 50]);
    assert.equal(ctx.store.getRepo('o/r149')!.stars, 5);
  });

  it('토큰이 없으면 별 정보 갱신은 건너뛴다', async () => {
    assert.deepEqual(await runRepoMeta(ctxNoToken()), { skipped: true, note: '토큰 없음' });
  });

  it('작게 나눠도 하나도 답하지 않으면 GitHub가 멈춘 것으로 보고 이번 갱신을 그만둔다', async () => {
    const { ctx, sizes } = manyRepos(150, () => true);
    await assert.rejects(runRepoMeta(ctx), /502/, '실패로 남아 스케줄러가 다시 돌린다');
    assert.deepEqual(sizes, [100, 50, 25, 25, 50, 25, 25], '첫 묶음만 25개까지 나눠 보고, 둘째 묶음은 묻지 않음');
  });
});

describe('skills.sh (2단계)', () => {
  it('실패하면 일주일 안의 이전 응답을 대신 쓰고, 그보다 오래됐으면 실패한다', async () => {
    const ctx = ctxWithToken();
    const old = [{ id: 'a/b/pdf', source: 'a/b', skillId: 'pdf', name: 'pdf', installs: 5 }];
    ctx.store.putCached('skillssh:20:pdf', old);
    const age = (days: number) =>
      ctx.store.db.prepare("UPDATE search_cache SET created_at = ? WHERE key = 'skillssh:20:pdf'").run(new Date(Date.now() - days * 86_400_000).toISOString());
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
    age(3);
    assert.deepEqual(await searchSkillsSh(ctx.store, 'pdf'), old);
    age(8);
    await assert.rejects(searchSkillsSh(ctx.store, 'pdf'), /503/);
  });
});

describe('GitHub 호출 한도와 검색 캐시 (2단계)', () => {
  it('버킷은 정한 만큼만 몰아서 보내고, 대기가 너무 길면 줄 서지 않고 바로 포기한다', async () => {
    const b = new TokenBucket(9, 2);
    await b.take();
    await b.take();
    assert.ok(b.waitTime() > 0, '버스트 2개 뒤에는 기다려야 함');
    await assert.rejects(b.take({ maxWaitMs: 100 }), RateLimitWait);
  });

  it('같은 키워드의 코드 검색은 한 번만 부르고, 동시에 와도 요청을 합친다', async () => {
    const ctx = ctxWithToken();
    const calls = fakeCodeSearch();
    const [a, b] = await Promise.all([ctx.github.searchSkillFiles(['pdf', 'tables']), ctx.github.searchSkillFiles(['pdf', 'tables'])]);
    await ctx.github.searchSkillFiles(['pdf', 'tables']);
    assert.equal(calls.length, 1);
    assert.deepEqual(a, b);
    assert.equal(a[0].repo, 'a/b');
    // a result-cache clear (sync) keeps it
    ctx.store.clearSearchCache();
    await ctx.github.searchSkillFiles(['pdf', 'tables']);
    assert.equal(calls.length, 1);
  });

  it('GitHub가 잘라 보낸(incomplete) 결과는 저장하지 않는다', async () => {
    const ctx = ctxWithToken();
    const calls = fakeCodeSearch({ incomplete: true });
    await ctx.github.searchSkillFiles(['docker']);
    await ctx.github.searchSkillFiles(['docker']);
    assert.equal(calls.length, 2);
  });

  it('한도가 바닥났다고 들은 뒤에는 reset 전까지 부르지 않고 바로 실패한다', async () => {
    const ctx = ctxWithToken();
    const calls = fakeCodeSearch({ remaining: '0', status: 403 });
    await assert.rejects(ctx.github.searchSkillFiles(['one']));
    await assert.rejects(ctx.github.searchSkillFiles(['two']), /한도 소진/);
    assert.equal(calls.length, 1);
  });
});

describe('커밋 조회 캐시 (점검 R1-1, R1-4)', () => {
  const A = 'a'.repeat(40);

  it('못 찾은(오프라인일 수도 있는) 답은 몇 초만 기억하고, 찾은 커밋은 10분 기억한다', async () => {
    const ctx = ctxNoToken();
    let calls = 0;
    let answer: { sha: string; defaultBranch: string | null } | null = null;
    ctx.github.remoteRef = async () => (calls++, answer);
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      assert.equal(await ctx.github.resolveRef('o/r', null), null);
      assert.equal(await ctx.github.resolveRef('o/r', null), null);
      assert.equal(calls, 1, '바로 다시 물으면 기억한 답');
      now += 6_000;
      answer = { sha: A, defaultBranch: 'main' };
      assert.equal((await ctx.github.resolveRef('o/r', null))?.sha, A, '실패한 조회는 10분이 아니라 몇 초 뒤 다시 묻는다');
      assert.equal(calls, 2);
      now += 60_000;
      answer = null;
      assert.equal((await ctx.github.resolveRef('o/r', null))?.sha, A);
      assert.equal(calls, 2, '찾은 커밋은 그대로 10분');
    } finally {
      Date.now = realNow;
    }
  });

  it('동시에 두 번 물으면 조회는 한 번이다 (못 찾은 답이어도)', async () => {
    const ctx = ctxNoToken();
    let calls = 0;
    ctx.github.remoteRef = async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return null;
    };
    assert.deepEqual(await Promise.all([ctx.github.resolveRef('o/r', null), ctx.github.resolveRef('O/R', null)]), [null, null]);
    assert.equal(calls, 1);
  });

  /** A fake API: HEAD is commit A by the commits call, while the HEAD tree is already a later push's (b.md). */
  function fakeHead() {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const path = String(url).replace('https://api.github.com/repos/o/r/', '');
      calls.push(path);
      if (path === 'commits/HEAD') return new Response(A, { status: 200 });
      const file = path.startsWith(`git/trees/${A}`) ? 'a.md' : path.startsWith('git/trees/HEAD') ? 'b.md' : null;
      if (!file) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ truncated: false, tree: [{ path: file, type: 'blob', size: 1, sha: 'f'.repeat(40) }] }), { status: 200 });
    }) as typeof fetch;
    return calls;
  }

  it('머리 커밋을 이미 알면 그 커밋의 트리를 받는다: 지금의 HEAD 트리를 옛 커밋 이름으로 저장하지 않는다', async () => {
    const ctx = ctxWithToken();
    const calls = fakeHead();
    assert.equal((await ctx.github.resolveRef('o/r', null))?.sha, A);
    const tree = await ctx.github.getTreeAtHead('o/r');
    assert.deepEqual([tree.sha, tree.entries.map((e) => e.path)], [A, ['a.md']]);
    assert.deepEqual(calls, ['commits/HEAD', `git/trees/${A}?recursive=1`], 'HEAD 트리는 받지 않음');
    await ctx.github.getTreeAtHead('o/r');
    assert.equal(calls.length, 2, '다시 물으면 아무것도 받지 않음');
  });

  it('머리 커밋을 모르면 커밋과 HEAD 트리를 함께 받는다 (한 번의 왕복)', async () => {
    const ctx = ctxWithToken();
    const calls = fakeHead();
    const tree = await ctx.github.getTreeAtHead('o/r');
    assert.equal(tree.sha, A);
    assert.deepEqual([...calls].sort(), ['commits/HEAD', 'git/trees/HEAD?recursive=1']);
  });
});

describe('git 작업 폴더 정리 (점검 R1-10)', () => {
  it('gitTree가 만든 이름의 오래된 폴더만 지우고, 방금 만든 폴더와 다른 이름은 둔다', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-gitwork-'));
    const old = join(root, 'abcdef0123-a1b2c3');
    const fresh = join(root, 'abcdef0123-ffffff');
    const other = join(root, 'keep-me');
    for (const dir of [old, fresh, other]) mkdirSync(join(dir, 'objects'), { recursive: true });
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(old, hourAgo, hourAgo);
    utimesSync(other, hourAgo, hourAgo);
    assert.equal(await sweepGitWork(root), 1);
    assert.deepEqual([existsSync(old), existsSync(fresh), existsSync(other)], [false, true, true]);
    assert.equal(await sweepGitWork(join(root, 'nope')), 0, '없는 폴더는 조용히 0');
  });
});

describe('raw 다운로드 (2026-11-03)', () => {
  it('429를 받으면 모든 다운로드가 잠시 멈췄다가 다시 받는다', async () => {
    const ctx = ctxWithToken();
    const calls: number[] = [];
    const t0 = Date.now();
    globalThis.fetch = (async () => {
      calls.push(Date.now() - t0);
      return calls.length === 1 ? new Response('slow down', { status: 429 }) : new Response('text', { status: 200 });
    }) as typeof fetch;
    const [a, b] = await Promise.all([ctx.github.getRawText('o/r', 'main', 'a.md'), new Promise((r) => setTimeout(r, 50)).then(() => ctx.github.getRawText('o/r', 'main', 'b.md'))]);
    assert.equal(a.text, 'text');
    assert.equal(b.text, 'text');
    assert.equal(calls.length, 3);
    assert.ok(calls[1] >= 900 && calls[2] >= 900, `429 뒤 두 다운로드 모두 1초 기다림: ${calls}`);
  });
});
