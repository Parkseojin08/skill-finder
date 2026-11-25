// Web pure modules, run with node --test (project review 2026-11-02 #12: the web had no tests).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as server from '../../server/src/search/pipeline.ts';
import { foldResults, nameMatches, navigationalWord, repoMainSkill, SORTS } from '../src/lib/resultOrder.ts';
import type { ResultItem } from '../src/types.ts';

let n = 0;
function item(name: string, repo: string, over: Partial<ResultItem> = {}): ResultItem {
  n++;
  return {
    id: `gh:${repo}:skills/${name}-${n}`,
    name,
    description: '',
    sources: [],
    score: 50,
    breakdown: { R: 0.5, P: 0, F: 0, T: 0 },
    riskLevel: 'low',
    riskFlags: [],
    qualityWarnings: [],
    install: { method: 'skills-cli', command: '' },
    trust: 'community',
    categories: [],
    ...over,
  };
}

describe('검색 결과 순서·접기 (resultOrder.ts)', () => {
  it('기본 정렬: 이름에 검색어가 있는 것(tier) → 다운로드 → 스타', () => {
    const a = item('a', 'o/a', { installs: 10 });
    const b = item('b', 'o/b', { installs: 500 });
    const c = item('c', 'o/c', { installs: 1, tier: 1 });
    const d = item('d', 'o/d', { stars: 900 });
    const popular = SORTS.find((s) => s.key === 'popular')!;
    assert.deepEqual([a, b, c, d].sort(popular.compare).map((x) => x.name), ['c', 'b', 'a', 'd']);
  });

  it('같은 이름은 첫 번째 아래로 접고, 접힌 것이 더 위험하면 알린다', () => {
    const first = item('pdf', 'x/one', { installs: 100 });
    const copy = item('PDF', 'y/two', { installs: 5, riskLevel: 'high' });
    const other = item('docx', 'z/three');
    const rows = foldResults([first, other, copy], new Set(), new Set(), null);
    assert.deepEqual(rows.map((r) => r.item.name), ['pdf', 'docx']);
    assert.deepEqual(rows[0].same, { key: 'pdf', count: 1, riskier: true });
    const opened = foldResults([first, other, copy], new Set(), new Set(['pdf']), null);
    assert.deepEqual(opened.map((r) => r.item.name), ['pdf', 'PDF', 'docx']);
    assert.deepEqual(opened[1].copyOf, { key: 'pdf', last: true }, '펼친 사본에는 접기 표시');
    assert.equal(opened[0].copyOf, undefined);
  });

  it('한 저장소는 2개만 보이고 나머지는 "N개 더"로 접는다; 검색어와 같은 이름의 저장소는 이름 찾기 결과만 접지 않는다', () => {
    const many = ['a', 'b', 'c', 'd'].map((x) => item(x, 'big/rea'));
    const rows = foldResults(many, new Set(), new Set(), null);
    assert.deepEqual(rows.map((r) => r.item.name), ['a', 'b']);
    assert.deepEqual(rows[1].more, { repo: 'big/rea', count: 2 });
    assert.deepEqual(foldResults(many, new Set(['big/rea']), new Set(), null).map((r) => r.item.name), ['a', 'b', 'c', 'd']);
    // opened, the folded ones come right after the card with the button, before what followed it: the search page
    // shows them from there (on the next page when that card ended one)
    const between = [...many.slice(0, 2), item('x', 'o/x'), ...many.slice(2)];
    assert.deepEqual(foldResults(between, new Set(), new Set(), null).map((r) => r.item.name), ['a', 'b', 'x']);
    assert.deepEqual(foldResults(between, new Set(['big/rea']), new Set(), null).map((r) => r.item.name), ['a', 'b', 'c', 'd', 'x']);
    // named like the query or downloaded: the lookup's results stay; the repo's other skills fold as anywhere else
    const lookup = [item('rea-a', 'big/rea'), item('main', 'big/rea', { installs: 11216 }), item('rea-b', 'big/rea'), ...['x', 'y', 'z'].map((x) => item(x, 'big/rea'))];
    const kept = foldResults(lookup, new Set(), new Set(), 'rea', repoMainSkill(lookup, 'rea'));
    assert.deepEqual(kept.map((r) => r.item.name), ['rea-a', 'main', 'rea-b', 'x', 'y']);
    assert.deepEqual(kept.at(-1)?.more, { repo: 'big/rea', count: 1 });
  });
});

describe('서버와 웹이 같은 규칙을 쓴다 (전체 점검 #12)', () => {
  it('한 단어 검색어 판단과 이름 일치가 서버(pipeline.ts)와 같다', () => {
    for (const q of ['rea', 'PDF', '  pdf ', 'pdf tables', 'a', 'next.js', 'ui-ux', '한글', 'x'.repeat(101)]) {
      assert.equal(navigationalWord(q), server.navigationalWord(q), q);
    }
    const cases: Array<[string, string, string]> = [
      ['rea', 'gh:morluto/rea:skills/x', 'rea'],
      ['rea-tools', 'gh:o/r:skills/x', 'rea'],
      ['area', 'gh:o/r:skills/x', 'rea'],
      ['pdf', 'gh:o/r:skills/pdf', 'pdf'],
      ['flow', 'gh:react/react:.claude/skills/flow', 'react'],
    ];
    for (const [name, id, word] of cases) {
      const it = { ...item(name, 'o/r'), id };
      assert.equal(nameMatches(it, word), server.nameMatches({ name, id }, word), `${name} ${id} ${word}`);
    }
    // the same-name repo's main skill: one that stands out, none when the counts are even
    const sets: Array<[string, Array<[string, number | undefined]>]> = [
      ['rea', [['gh:morluto/rea:.agents/skills/r', 11216], ['gh:morluto/rea:.agents/skills/t', undefined]]],
      ['mastra', [['gh:mastra-ai/mastra:.claude/skills/a', 2633], ['gh:mastra-ai/mastra:.claude/skills/b', 2498]]],
      ['react', [['gh:react/react:.claude/skills/flow', undefined], ['gh:o/a:skills/react-x', 900]]],
    ];
    for (const [word, list] of sets) {
      const items = list.map(([id, installs]) => ({ ...item('x', 'o/r', { installs }), id }));
      assert.equal(repoMainSkill(items, word), server.repoMainSkill(items, word), word);
    }
  });
});

describe('SKILL.md 링크와 내보내기 (사용성 검토 2026-11-02)', () => {
  it('스킬 폴더 안을 가리키는 링크만 파일 경로로 본다', async () => {
    const { relativeTarget } = await import('../src/lib/links.ts');
    assert.equal(relativeTarget('./reference.md'), 'reference.md');
    assert.equal(relativeTarget('docs/a%20b.md#part'), 'docs/a b.md');
    assert.equal(relativeTarget('./a/./b.md'), 'a/b.md');
    for (const other of ['https://x.com', 'mailto:a@b.c', '#top', '/abs', '../outside.md', 'a/../../b', '..%5Cout.md', '%E0%A4%A', './', undefined]) {
      assert.equal(relativeTarget(other), null, String(other));
    }
  });

  it('결과를 JSON·Markdown으로 만든다 (표 구분자는 이스케이프)', async () => {
    const { resultsJson, resultsMarkdown } = await import('../src/lib/exportList.ts');
    const it1 = item('a|b', 'o/r', { installs: 5, sources: [{ kind: 'github', label: 'GitHub', url: 'https://github.com/o/r' }] });
    const json = JSON.parse(resultsJson('pdf', [it1]));
    assert.equal(json.query, 'pdf');
    assert.deepEqual(Object.keys(json.results[0]), ['id', 'name', 'repo', 'url', 'description', 'installs', 'stars', 'riskLevel', 'riskFlags', 'installCommand']);
    assert.equal(json.results[0].repo, 'o/r');
    const md = resultsMarkdown('pdf', [it1]);
    assert.match(md, /\| \[a\\|b\]\(https:\/\/github\.com\/o\/r\) \| o\/r \| 5 \|/);
  });
});

describe('공유 링크 (소개 사이트 /s/)', () => {
  it('스킬을 # 뒤에 담고, 같은 형식으로 다시 읽힌다', async () => {
    const { readShareLink, shareLink, SITE } = await import('../src/lib/shareLink.ts');
    const url = shareLink({ n: 'pdf', d: '표와 글을 PDF에서 뽑습니다 '.repeat(30), u: 'https://github.com/anthropics/skills/tree/x/skills/pdf', c: 'npx skills@1.7.4 add x --skill pdf', r: 'low', f: ['scripts'], i: 'gh:anthropics/skills:skills/pdf' });
    assert.ok(url.startsWith(`${SITE}/s/#v1.`));
    assert.match(url, /#v1\.[A-Za-z0-9_-]+$/, 'base64url만');
    const back = readShareLink(url)!;
    assert.equal(back.n, 'pdf');
    assert.equal(back.r, 'low');
    assert.deepEqual(back.f, ['scripts']);
    assert.ok(back.d!.length <= 300, '설명은 잘라서');
    assert.equal(readShareLink(shareLink({ n: 'x', u: 'https://evil.example/x' }))!.u, undefined, 'GitHub·skills.sh 주소만');
  });
});

describe('팀 프리셋 파일', () => {
  it('색인에 있는 설치 스킬과 플러그인만 담고, 같은 형식만 다시 읽는다', async () => {
    const { parsePreset, presetFrom } = await import('../src/lib/preset.ts');
    const data = {
      plugins: [{ id: 'tools@mk', indexed: true }, { id: 'local@mk', indexed: false }],
      skills: [{ skillId: 'gh:a/b:skills/x', name: 'x' }, { skillId: null, name: 'mine' }, { skillId: 'gh:a/b:skills/x', name: 'x' }],
    } as never;
    const p = presetFrom(data, 'team');
    assert.deepEqual(p.items, [{ plugin: 'tools@mk', name: 'tools' }, { id: 'gh:a/b:skills/x', name: 'x' }]);
    const back = parsePreset(JSON.stringify(p));
    assert.equal(back.name, 'team');
    assert.equal(back.items.length, 2);
    assert.throws(() => parsePreset('{"format":"other","version":1,"items":[]}'), /프리셋 파일이 아닙니다/);
    assert.throws(() => parsePreset('not json'), /JSON/);
    const many = parsePreset(JSON.stringify({ ...p, items: Array.from({ length: 500 }, (_, i) => ({ id: `gh:a/b:s${i}` })) }));
    assert.equal(many.items.length, 200, '200개까지만');
    assert.equal(many.skipped, 300, '넘친 개수를 알림');
  });
});

describe('화면 언어 (i18n)', () => {
  it('t()는 한국어 원문을 키로 쓰고 {0}을 채운다; 서버 문구는 사전의 틀에 맞춰 옮긴다', async () => {
    const { matchMessage, t } = await import('../src/i18n.ts');
    assert.equal(t('결과 {0}개', 3), '결과 3개', '테스트(브라우저 밖)는 한국어');
    const dict = {
      '스킬을 찾을 수 없습니다': 'Skill not found',
      '{0} 검색 실패 ({1})': '{0} search failed ({1})',
      'skills.sh 검색 실패 ({0})': 'skills.sh search failed: {0}',
      '시간 초과': 'timed out',
    };
    assert.equal(matchMessage(dict, '스킬을 찾을 수 없습니다'), 'Skill not found');
    assert.equal(matchMessage(dict, 'GitHub 검색 실패 (rate limit)'), 'GitHub search failed (rate limit)');
    assert.equal(matchMessage(dict, 'skills.sh 검색 실패 (시간 초과)'), 'skills.sh search failed: timed out', '더 긴(구체적인) 틀이 먼저, 채운 값도 옮김');
    assert.equal(matchMessage(dict, '모르는 문구'), '모르는 문구');
  });
});
