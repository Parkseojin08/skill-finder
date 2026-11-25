// Stage 3, bundle D (feature review 2026-11-04): the page's side of F19 (filters sent to the server, the same
// conditions as server/src/search/facets.ts) and F20 (which repo a result comes from).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runFeatures } from '../../server/src/search/facets.ts';
import { itemRepo, ownerOf, placeWithoutRepo } from '../src/lib/ownerPrefs.ts';
import { belowLiftedMinimum, BROWSE_PAGE_SIZE, browseMorePages, browseQuery, hiddenRepoTotal, itemRunFeatures, itemUpdatedWithin, RUN_FEATURES, sameFacets, toServerFacets, UPDATED_WITHIN } from '../src/lib/searchExtras.ts';
import * as serverFacets from '../../server/src/search/facets.ts';

const NONE = { trust: [], category: [], method: [] };

describe('F19 전체에서 다시 찾기: 보내는 조건', () => {
  it('고른 것이 없으면 null(보통 검색), 있으면 정렬해 보낸다', () => {
    assert.equal(toServerFacets(NONE), null);
    assert.equal(toServerFacets({ ...NONE, license: [], run: [], updated: [], owner: [], trusted: [] }), null);
    assert.deepEqual(toServerFacets({ trust: ['partner', 'official'], category: ['security'], method: [], updated: ['90d'], trusted: ['trusted'], owner: ['b', 'a'] }), {
      trust: ['official', 'partner'],
      category: ['security'],
      updated: '90d',
      trusted: true,
      owner: ['a', 'b'],
    });
    assert.ok(sameFacets(NONE, null));
    assert.ok(sameFacets({ ...NONE, category: ['a', 'b'] }, { ...NONE, category: ['b', 'a'] }));
    assert.ok(!sameFacets({ ...NONE, category: ['a'] }, null));
  });

  it('값 목록은 서버와 같다', () => {
    assert.deepEqual([...RUN_FEATURES], [...serverFacets.RUN_FEATURES]);
    assert.deepEqual([...UPDATED_WITHIN], [...serverFacets.UPDATED_WITHIN]);
  });

  it('실행 특성은 서버의 runFeatures와 같게 판정한다', () => {
    const cases: Array<[string[], boolean]> = [
      [[], false],
      [['preapprovedBash'], false],
      [['unscopedBash', 'pluginMcp'], true],
      [['skillHooks'], true],
      [['scripts', 'rmRf'], false],
    ];
    for (const [flags, manual] of cases) {
      assert.deepEqual(itemRunFeatures({ riskFlags: flags, ...(manual ? { manualOnly: true as const } : {}) }), runFeatures(flags, manual), flags.join(','));
    }
  });

  it('업데이트 창: 30일 안이면 90일·1년에도 든다, 모르면 없음', () => {
    const now = Date.parse('2026-11-09T00:00:00Z');
    assert.deepEqual(itemUpdatedWithin({ lastCommitAt: '2026-11-01T00:00:00Z' }, now), ['30d', '90d', '1y']);
    assert.deepEqual(itemUpdatedWithin({ lastCommitAt: '2026-06-01T00:00:00Z' }, now), ['1y']);
    assert.deepEqual(itemUpdatedWithin({ lastCommitAt: '2020-01-01T00:00:00Z' }, now), []);
    assert.deepEqual(itemUpdatedWithin({}, now), []);
  });
});

describe('F20 결과의 저장소', () => {
  it('GitHub 색인 id에서, 아니면 자기 출처 링크에서 owner/repo를 소문자로', () => {
    assert.equal(itemRepo({ id: 'gh:Obra/Superpowers:skills/tdd', sources: [] }), 'obra/superpowers');
    assert.equal(
      itemRepo({ id: 'pdf@anthropic-agent-skills:pdf', sources: [{ kind: 'marketplace', label: '공식', url: 'https://github.com/anthropics/skills/tree/abc/skills/pdf' }] }),
      'anthropics/skills',
    );
    assert.equal(itemRepo({ id: 'wk:docs.example.com:x', sources: [{ kind: 'skillssh', label: 'skills.sh', url: 'https://skills.sh/docs.example.com/x' }] }), null);
    assert.equal(ownerOf('Obra/Superpowers'), 'obra');
    assert.equal(ownerOf(null), null);
  });

  it('둘러보기 주소: showHidden은 켰을 때만', () => {
    assert.equal(browseQuery({ cat: 'testing' }, 1, 'medium', false).showHidden, undefined);
    assert.equal(browseQuery({ cat: 'testing' }, 1, 'medium', false, true).showHidden, '1');
  });

  it('F17 둘러보기: 더 불러오기는 다음 쪽을, 그 사이 숨긴 저장소가 있으면 첫 쪽부터 다시 읽는다', () => {
    assert.deepEqual(browseMorePages(50, 50, 1), [2]);
    assert.deepEqual(browseMorePages(100, 100, 2), [3]);
    assert.deepEqual(browseMorePages(50, 20, 1), [1]);
    assert.deepEqual(browseMorePages(100, 70, 2), [1, 2]);
    assert.deepEqual(browseMorePages(100, 50, 2), [1, 2]);
    assert.deepEqual(browseMorePages(50, 0, 1), [1]);
  });

  it('F17 둘러보기: 저장소를 숨긴 뒤 더 불러와도 건너뛰는 카드가 없다', () => {
    // 120 cards; x/hidden holds 30 of the first 50
    const full = Array.from({ length: 120 }, (_, i) => ({ id: `c${i}`, repo: i < 50 && i % 5 < 3 ? 'x/hidden' : `o/r${i}` }));
    const pageOf = <T>(list: T[], page: number) => list.slice((page - 1) * BROWSE_PAGE_SIZE, page * BROWSE_PAGE_SIZE);
    const loaded = pageOf(full, 1);
    // the repo is hidden from a card: its cards leave the screen, and the server's list
    const kept = loaded.filter((c) => c.repo !== 'x/hidden');
    const server = full.filter((c) => c.repo !== 'x/hidden');
    assert.equal(kept.length, 20);
    const pages = browseMorePages(loaded.length, kept.length, 1);
    const shown = pages.flatMap((p) => pageOf(server, p));
    // what replaces the list: the server's list from its start, every kept card in it and 30 more after them
    assert.deepEqual(shown, server.slice(0, shown.length));
    assert.ok(kept.every((c) => shown.includes(c)));
    assert.equal(shown.length, 50);
    // the old way (the next page of the shorter list, added to the kept cards) skipped the 30 cards in between
    const old = [...kept, ...pageOf(server, 2)];
    assert.ok(!old.includes(server[20]));
  });

  it('숨긴 저장소 칩: 저장소 수는 다 알 때만 센다(둘러보기는 카드 수만 안다)', () => {
    assert.equal(hiddenRepoTotal(null, 1), 1);
    assert.equal(hiddenRepoTotal({ hiddenByPrefs: 5 }, 1), 0);
    assert.equal(hiddenRepoTotal({ hiddenByPrefs: 5, hiddenRepos: 2 }, 1), 3);
    assert.equal(hiddenRepoTotal({}, 0), 0);
  });

  it('카드의 저장소를 숨기면 포커스는 남는 카드 가운데 그 자리로 간다', () => {
    const repos = ['a/x', 'b/y', 'a/x', 'c/z'];
    assert.equal(placeWithoutRepo(repos, 2), 1);
    assert.equal(placeWithoutRepo(repos, 0), 0);
    assert.equal(placeWithoutRepo(repos, 1), 1);
    assert.equal(placeWithoutRepo(repos, 3), 3);
  });
});

describe('별 기준을 푼 결과의 "별 N 미만" 칩', () => {
  it('공식·파트너는 원래 별 기준이 없어 칩을 달지 않는다(D#243d)', () => {
    assert.equal(belowLiftedMinimum({ trust: 'official', stars: null }, 5000), undefined);
    assert.equal(belowLiftedMinimum({ trust: 'partner', stars: 140 }, 5000), undefined);
  });

  it('커뮤니티는 기준 미만이거나 별 수를 모르면 그 기준을 단다', () => {
    assert.equal(belowLiftedMinimum({ trust: 'community', stars: null }, 5000), 5000);
    assert.equal(belowLiftedMinimum({ trust: 'community', stars: 4999 }, 5000), 5000);
    assert.equal(belowLiftedMinimum({ trust: 'community', stars: 5000 }, 5000), undefined);
  });

  it('기준을 풀지 않은 검색에는 칩이 없다', () => {
    assert.equal(belowLiftedMinimum({ trust: 'community', stars: 10 }, null), undefined);
  });
});
