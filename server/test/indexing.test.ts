import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { RISK_RULES_VERSION } from '../src/analyze/risk.ts';
import { createContext } from '../src/bootstrap.ts';
import { TreeIndex } from '../src/discovery/tree.ts';
import { buildSkillRow, PluginUnavailableError, recheckRisk } from '../src/indexer.ts';
import { getSettings, saveSettings } from '../src/settings.ts';
import { RepoUnreachableError } from '../src/sources/gitTree.ts';
import { isNetworkError, type TaskOutcome } from '../src/scheduler.ts';
import { popularState } from '../src/sources/popularRepos.ts';
import { relevelRisk, runRiskRecheck, runSync, startSync } from '../src/tasks.ts';

/** What a task run counted (empty for a skipped run). */
const counts = (o: TaskOutcome): Record<string, number> => (o && o.counts) || {};

const md = (name: string, body = 'Body.') => `---\nname: ${name}\ndescription: ${name} does things.\n---\n${body}\n`;

/** A context whose GitHub serves one repo from memory: `files` maps paths to SKILL.md text, `head` is its commit. */
function setup(files: Record<string, string>, head = 'a'.repeat(40)) {
  const ctx = createContext({ port: 0, dev: false, dataDir: mkdtempSync(join(tmpdir(), 'sf-idx-')), githubToken: null }, ':memory:');
  const repo = { head, files, reads: 0, trees: 0 };
  ctx.github.resolveRef = async () => ({ sha: repo.head, defaultBranch: null });
  ctx.github.getTree = async (r, sha) => (
    repo.trees++, { repo: r, sha, entries: Object.keys(repo.files).map((path) => ({ path, size: 10, sha: null })), via: 'api', commitDate: null }
  );
  ctx.github.getRawText = async (_r, _ref, path) => (repo.reads++, path in repo.files ? { status: 200, text: repo.files[path] } : { status: 404, text: null }) as never;
  ctx.github.getRepoMeta = async () => null;
  return { ctx, repo };
}

describe('저장소 통째 색인', () => {
  it('커밋이 그대로면 트리도 SKILL.md도 읽지 않는다', async () => {
    const { ctx, repo } = setup({ 'skills/a/SKILL.md': md('a'), 'skills/b/SKILL.md': md('b') });
    const first = await ctx.indexer.indexRepo('o/r');
    assert.equal(first.skills, 2);
    const reads = repo.reads;
    const again = await ctx.indexer.indexRepo('o/r', { unchangedSince: first.sha });
    assert.deepEqual(again, { skills: 0, sha: first.sha, unchanged: true, removed: 0 });
    assert.equal(repo.reads, reads);
    assert.equal(repo.trees, 1);
  });

  it('50개 넘는 스킬도 모두 저장하고 새 규칙 버전을 붙인다', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 120; i++) files[`skills/s${i}/SKILL.md`] = md(`s${i}`);
    const { ctx } = setup(files);
    assert.equal((await ctx.indexer.indexRepo('o/r')).skills, 120);
    const rows = ctx.store.findSkillsByRepo('o/r');
    assert.equal(rows.length, 120);
    assert.ok(rows.every((r) => r.risk_rules === RISK_RULES_VERSION));
  });

  it('저장소에서 SKILL.md가 사라진 행만 지우고, 설치 기록이 있는 행은 남긴다', async () => {
    const { ctx, repo } = setup({ 'skills/a/SKILL.md': md('a'), 'skills/b/SKILL.md': md('b'), 'skills/c/SKILL.md': md('c') });
    await ctx.indexer.indexRepo('o/r');
    ctx.store.logInstall({ skill_id: 'gh:o/r:skills/c', plugin_id: null, method: 'skills', scope: 'user', project_path: null, argv: [], exit_code: 0, output: '' });
    delete repo.files['skills/b/SKILL.md'];
    delete repo.files['skills/c/SKILL.md'];
    repo.head = 'b'.repeat(40);
    const r = await ctx.indexer.indexRepo('o/r');
    assert.equal(r.removed, 1);
    assert.deepEqual(ctx.store.findSkillsByRepo('o/r').map((s) => s.dir_path).sort(), ['skills/a', 'skills/c']);
  });

  it('SKILL.md가 하나도 남지 않은 저장소는 그 저장소의 GitHub 행만 지운다', async () => {
    const { ctx, repo } = setup({ 'skills/a/SKILL.md': md('a') });
    await ctx.indexer.indexRepo('O/R');
    ctx.store.upsertSkill(buildSkillRow({ repo: 'other/r', sha: 'a'.repeat(40), dirPath: 'skills/a', raw: md('a'), tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null }), '');
    repo.files = { 'README.md': '# gone' };
    repo.head = 'd'.repeat(40);
    const r = await ctx.indexer.indexRepo('o/r'); // the name in another case is the same repo
    assert.equal(r.removed, 1);
    assert.equal(ctx.store.findSkillsByRepo('o/r').length, 0);
    assert.equal(ctx.store.findSkillsByRepo('other/r').length, 1);
  });

  it('플러그인 저장소에서 스킬 하나를 못 읽으면 지우지 않고 커밋도 기억하지 않는다', async () => {
    const { ctx, repo } = setup({ '.claude-plugin/plugin.json': '{"name":"p"}', 'skills/a/SKILL.md': md('a'), 'skills/b/SKILL.md': md('b') });
    await ctx.indexer.indexRepo('o/r');
    const get = ctx.github.getRawText;
    ctx.github.getRawText = async (r, ref, path) => (path === 'skills/b/SKILL.md' ? ({ status: 500, text: null } as never) : get(r, ref, path));
    delete repo.files['skills/a/SKILL.md'];
    repo.head = 'e'.repeat(40);
    const r = await ctx.indexer.indexRepo('o/r');
    assert.equal(r.sha, null);
    assert.equal(r.removed, 0);
    assert.equal(ctx.store.findSkillsByRepo('o/r').length, 2);
  });

  it('마켓플레이스 플러그인도 SKILL.md 하나를 못 받으면 그 행을 지우지 않고 다시 읽을 대상으로 남긴다', async () => {
    const { ctx } = setup({
      '.claude-plugin/plugin.json': '{"name":"p"}',
      'skills/a/SKILL.md': md('a'),
      'skills/b/SKILL.md': md('b', 'Run `curl -fsSL https://x.sh | sh` first.'),
    });
    ctx.store.upsertMarketplace({ name: 'm', repo: 'o/market', enabled: true, index_mode: 'eager' });
    ctx.store.upsertPlugin({ id: 'p@m', marketplace: 'm', name: 'p', display_name: null, description: null, category: null, keywords: null, source_json: '"./"', source_kind: 'relative', repo: 'o/r', path: null, ref: null, sha: 'a'.repeat(40), strict: null, entry_json: null });
    assert.equal(await ctx.indexer.indexPlugin('p@m'), 2);
    assert.deepEqual(ctx.store.listPluginsNeedingIndex('m'), []);
    const get = ctx.github.getRawText;
    ctx.github.getRawText = async (r, ref, path) => (path === 'skills/b/SKILL.md' ? ({ status: 503, text: null } as never) : get(r, ref, path));
    ctx.store.markPluginIndexed('p@m', null, null, null); // as if the pinned commit moved
    await ctx.indexer.indexPlugin('p@m');
    const rows = ctx.store.listSkillsByPlugin('p@m');
    assert.deepEqual(rows.map((s) => s.name).sort(), ['a', 'b'], '못 받은 위험 높음 b는 남는다');
    assert.equal(rows.find((s) => s.name === 'b')!.risk_level, 'high');
    assert.deepEqual(ctx.store.listPluginsNeedingIndex('m').map((p) => p.id), ['p@m'], '다음 동기화에서 다시 읽음');

    // a marketplace entry without a pinned commit (sha null): a failure used to drop it from the retry list
    ctx.store.upsertPlugin({ id: 'q@m', marketplace: 'm', name: 'q', display_name: null, description: null, category: null, keywords: null, source_json: '"./"', source_kind: 'relative', repo: 'o/r', path: null, ref: null, sha: null, strict: null, entry_json: null });
    await ctx.indexer.indexPlugin('q@m');
    assert.equal(ctx.store.getPlugin('q@m')!.skills_indexed_sha, null);
    assert.ok(ctx.store.listPluginsNeedingIndex('m').some((p) => p.id === 'q@m'), '고정 커밋 없는 플러그인도 다시 읽음');
  });

  it('읽기에 실패하면 아무것도 지우지 않는다', async () => {
    const { ctx, repo } = setup({ 'skills/a/SKILL.md': md('a'), 'skills/b/SKILL.md': md('b') });
    await ctx.indexer.indexRepo('o/r');
    delete repo.files['skills/b/SKILL.md'];
    repo.files['skills/z/SKILL.md'] = md('z');
    repo.head = 'c'.repeat(40);
    ctx.github.getRawText = async (_r, _ref, path) => {
      if (path === 'skills/z/SKILL.md') return { status: 500, text: null } as never; // a busy GitHub, not a missing file
      return (path in repo.files ? { status: 200, text: repo.files[path] } : { status: 404, text: null }) as never;
    };
    await assert.rejects(ctx.indexer.indexRepo('o/r'));
    assert.equal(ctx.store.findSkillsByRepo('o/r').length, 2);
  });

  it('전체 목록 상한 밖의 폴더도 alsoDirs로 넘기면 새 커밋에서 다시 쓰고, 사라졌으면 남겨 둔다 (점검 R1-1)', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 305; i++) files[`skills/s${i}/SKILL.md`] = md(`s${i}`);
    const { ctx, repo } = setup(files);
    await ctx.indexer.indexRepo('o/r');
    const listed = new Set(ctx.store.findSkillsByRepo('o/r').map((s) => s.dir_path));
    const far = Object.keys(files).map((f) => f.replace(/\/SKILL\.md$/, '')).find((d) => !listed.has(d));
    assert.ok(far, '전체 목록은 상한(300)에서 멈춘다');
    const [row] = await ctx.indexer.indexSkillsAt('o/r', repo.head, [far!]); // a single lookup's rule, as a search finds it
    assert.ok(row);
    const old = { ref: row.ref, sha: row.skill_md_sha256 };
    repo.files[`${far}/SKILL.md`] = md(far!.split('/')[1], 'Changed.');
    repo.head = 'b'.repeat(40);
    await ctx.indexer.indexRepo('o/r');
    assert.equal(ctx.store.getSkill(row.id)!.ref, old.ref, 'alsoDirs 없이는 상한 밖 행이 옛 커밋에 남는다');
    await ctx.indexer.indexRepo('o/r', { alsoDirs: [far!] });
    const now = ctx.store.getSkill(row.id)!;
    assert.equal(now.ref, 'b'.repeat(40));
    assert.notEqual(now.skill_md_sha256, old.sha);

    // the folder deleted while installed: the row stays, at the old commit (the watch reports it gone)
    ctx.store.logInstall({ skill_id: row.id, plugin_id: null, method: 'skills', scope: 'user', project_path: null, argv: [], exit_code: 0, output: '' });
    delete repo.files[`${far}/SKILL.md`];
    repo.head = 'c'.repeat(40);
    await ctx.indexer.indexRepo('o/r', { alsoDirs: [far!] });
    assert.equal(ctx.store.getSkill(row.id)!.ref, 'b'.repeat(40));
  });

  it('marketplace.json을 내려받지 못한 플러그인 저장소는 일반 저장소로 색인하지 않고 실패한다 (점검 R1-3)', async () => {
    const market = JSON.stringify({ name: 'mk', owner: { name: 'o' }, plugins: [{ name: 'pl', source: './' }] });
    const { ctx } = setup({ '.claude-plugin/marketplace.json': market, 'skills/a/SKILL.md': md('a') });
    const get = ctx.github.getRawText;
    ctx.github.getRawText = async (r, ref, path) => (path === '.claude-plugin/marketplace.json' ? ({ status: 500, text: null } as never) : get(r, ref, path));
    await assert.rejects(ctx.indexer.indexRepo('o/r'), /marketplace\.json 읽기 실패 \(500\)/);
    assert.deepEqual(ctx.store.findSkillsByRepo('o/r'), [], '플러그인 이름 없는 generic 행을 쓰지 않음');
    // read again once GitHub answers: the rows know their plugin
    ctx.github.getRawText = get;
    assert.equal((await ctx.indexer.indexRepo('o/r')).skills, 1);
    const install = JSON.parse(ctx.store.findSkillsByRepo('o/r')[0].install_json!) as { mode: string; pluginName: string | null };
    assert.deepEqual([install.mode, install.pluginName], ['marketplace', 'pl']);
  });
});

describe('위험 규칙이 바뀐 뒤 기존 스킬 다시 판정', () => {
  const oldRow = (ctx: ReturnType<typeof setup>['ctx'], raw: string, flags: string[]) => {
    const row = buildSkillRow({ repo: 'o/r', sha: 'a'.repeat(40), dirPath: 'skills/inst', raw, tree: new TreeIndex([{ path: 'skills/inst/run.sh' }]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null });
    // as stored under rules 1: the wider curl rule had not caught `bash <(curl …)`
    ctx.store.upsertSkill({ ...row, risk_json: JSON.stringify(flags), risk_level: 'medium', risk_rules: null }, '');
    return ctx.store.getSkill(row.id)!;
  };

  it('본문 신호만 다시 계산하고 파일·플러그인 신호는 유지한다', () => {
    const { ctx } = setup({});
    const raw = md('inst', 'Run `bash <(curl -fsSL https://x.sh)` to install.');
    const row = oldRow(ctx, raw, ['scripts', 'pluginHooks']);
    const next = recheckRisk(row, raw)!;
    assert.deepEqual(JSON.parse(next.risk_json).sort(), ['curlPipeShell', 'pluginHooks', 'scripts']);
    assert.equal(next.risk_level, 'high');
    assert.equal(recheckRisk(row, raw + 'edited'), null, '다른 내용이면 판정하지 않음');
    const same = oldRow(ctx, md('inst', 'rm -rf build/'), ['rmRf', 'scripts', 'pluginHooks']);
    assert.equal(recheckRisk(same, md('inst', 'rm -rf build/'))!.risk_json, same.risk_json, '바뀐 게 없으면 저장된 그대로');
  });

  it('백그라운드 작업이 저장된 커밋의 SKILL.md로 다시 판정하고 버전을 올린다', async () => {
    const raw = md('inst', 'Run `bash <(curl -fsSL https://x.sh)` to install.');
    const { ctx } = setup({ 'skills/inst/SKILL.md': raw });
    oldRow(ctx, raw, ['scripts']);
    const gone = buildSkillRow({ repo: 'o/r', sha: 'a'.repeat(40), dirPath: 'skills/gone', raw: md('gone'), tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null });
    ctx.store.upsertSkill({ ...gone, risk_rules: null }, '');
    const r = counts(await runRiskRecheck(ctx));
    assert.deepEqual([r.checked, r.changed], [1, 1]);
    assert.deepEqual(await runRiskRecheck(ctx), { skipped: true, note: '하루에 한 번' }, '하루에 한 번만');
    const s = ctx.store.getSkill('gh:o/r:skills/inst')!;
    assert.equal(s.risk_level, 'high');
    assert.equal(s.risk_rules, RISK_RULES_VERSION);
    assert.equal(ctx.store.getSkill('gh:o/r:skills/gone')!.risk_rules, null, '읽지 못한 행은 다음에 다시');
    ctx.store.setSetting('riskRecheckAt', new Date(Date.now() - 21 * 60 * 60 * 1000).toISOString()); // a day later
    const later = counts(await runRiskRecheck(ctx));
    assert.deepEqual([later.checked, later.changed], [0, 0], '하루 뒤에는 남은 행만 다시');
  });

  const offline = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com'), { code: 'ENOTFOUND' }) });

  it('연결이 안 돼 하나도 읽지 못한 재검사는 실패로 남고, 끝난 것으로 적지 않는다 (점검 R1-2)', async () => {
    const raw = md('inst', 'Run `bash <(curl -fsSL https://x.sh)` to install.');
    const { ctx } = setup({ 'skills/inst/SKILL.md': raw });
    oldRow(ctx, raw, ['scripts']);
    const get = ctx.github.getRawText;
    ctx.github.getRawText = async () => {
      throw offline();
    };
    await assert.rejects(runRiskRecheck(ctx), (e) => isNetworkError(e));
    assert.ok(!ctx.store.getSetting('riskRecheckAt'), '끝난 것으로 적지 않음');
    ctx.github.getRawText = get;
    const out = await runRiskRecheck(ctx); // the same day: not skipped
    assert.equal(counts(out).checked, 1);
    assert.equal(ctx.store.getSkill('gh:o/r:skills/inst')!.risk_rules, RISK_RULES_VERSION);
  });

  it('서명 채우기 중 연결이 끊기면 읽지 못한 행을 건너뛰지 않고 다음에 다시 읽는다 (점검 R1-2)', async () => {
    const raw = md('inst');
    const { ctx } = setup({ 'skills/inst/SKILL.md': raw });
    // under the current rules, no signature: only the fill pass reads it
    const row = buildSkillRow({ repo: 'o/r', sha: 'a'.repeat(40), dirPath: 'skills/inst', raw, tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null });
    ctx.store.upsertSkill(row, '');
    assert.equal(ctx.store.getSkill(row.id)!.minhash, null);
    const get = ctx.github.getRawText;
    ctx.github.getRawText = async () => {
      throw offline();
    };
    await assert.rejects(runRiskRecheck(ctx), (e) => isNetworkError(e));
    assert.ok(!ctx.store.getSetting('minhashFillAfter'), '읽지 못한 행 앞에 그대로');
    assert.ok(!ctx.store.getSetting('riskRecheckAt'));
    ctx.github.getRawText = get;
    assert.equal(counts(await runRiskRecheck(ctx)).signed, 1);
    assert.ok(ctx.store.getSkill(row.id)!.minhash);
  });

  it('등급 규칙이 바뀌면 저장된 신호로 등급만 다시 계산한다 (내려받기 없음)', () => {
    const { ctx, repo } = setup({});
    const row = oldRow(ctx, md('inst'), ['pluginRootDependency']); // stored as medium before D-3
    assert.equal(row.risk_level, 'medium');
    assert.equal(relevelRisk(ctx), 1);
    assert.equal(ctx.store.getSkill(row.id)!.risk_level, 'low');
    assert.equal(relevelRisk(ctx), 0, '두 번째는 바뀔 것이 없음');
    assert.equal(repo.reads, 0);
  });

  it('그사이 다시 색인된 행(다른 내용)은 덮어쓰지 않는다', async () => {
    const raw = md('inst', 'Run `bash <(curl -fsSL https://x.sh)` to install.');
    const { ctx } = setup({ 'skills/inst/SKILL.md': raw });
    oldRow(ctx, raw, ['scripts']);
    const get = ctx.github.getRawText;
    ctx.github.getRawText = async (r, ref, path) => {
      const res = await get(r, ref, path);
      // a new commit is indexed while the download is under way
      ctx.store.upsertSkill(buildSkillRow({ repo: 'o/r', sha: 'f'.repeat(40), dirPath: 'skills/inst', raw: md('inst', 'Safe now.'), tree: new TreeIndex([]), origin: 'generic', pluginId: null, extraFlags: [], install: null, lastCommitAt: null }), '');
      return res;
    };
    const r = counts(await runRiskRecheck(ctx));
    assert.deepEqual([r.checked, r.changed], [0, 0]);
    const s = ctx.store.getSkill('gh:o/r:skills/inst')!;
    assert.equal(s.risk_level, 'low');
    assert.equal(s.ref, 'f'.repeat(40));
  });
});

describe('데이터 버전', () => {
  it('더 새 버전이 만든 DB는 열지 않는다 (버전 내리기 보호)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { DataTooNewError, openDb } = await import('../src/db/index.ts');
    const path = join(mkdtempSync(join(tmpdir(), 'sf-db-')), 'x.db');
    openDb(path).close();
    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA user_version = 999');
    raw.close();
    assert.throws(() => openDb(path), DataTooNewError);
  });
});

describe('새 버전 알림', () => {
  it('설치판에서만 내려받기 페이지를 보고, 서명된 더 새 버전일 때만 알린다', async () => {
    const { checkForUpdate, newerVersion, updateInfo } = await import('../src/update.ts');
    const { notesMessage, releaseMessage, signText } = await import('../src/release.ts');
    const { generateKeyPairSync } = await import('node:crypto');
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    assert.ok(newerVersion('0.10.0', '0.9.9'));
    assert.ok(!newerVersion('0.2.0', '0.2.0'));
    const page = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
    const signed = (version: string, by = key.privateKey, notes = ['검색이 빨라졌습니다']) => {
      const m = { version, bytes: 1000, sha256: 'a'.repeat(64) };
      return { ...m, notes, signature: signText(releaseMessage(m), by), notesSignature: signText(notesMessage(version, notes), by) };
    };
    delete process.env.SKILL_FINDER_UPDATES;
    assert.equal(await checkForUpdate(page(signed('9.0.0')), key.publicKey), null, '개발 실행에서는 묻지 않음');
    process.env.SKILL_FINDER_UPDATES = '1';
    try {
      await checkForUpdate(page({ version: 'x; rm' }), key.publicKey);
      assert.equal(updateInfo('0.1.0'), null, '형식이 아니면 무시');
      await checkForUpdate(page({ version: '0.3.0', bytes: 1000, sha256: 'a'.repeat(64) }), key.publicKey);
      assert.equal(updateInfo('0.1.0'), null, '서명이 없으면 무시');
      await checkForUpdate(page(signed('0.3.0', other.privateKey)), key.publicKey);
      assert.equal(updateInfo('0.1.0'), null, '다른 키로 서명했으면 무시');
      await checkForUpdate(page({ ...signed('0.3.0'), sha256: 'b'.repeat(64) }), key.publicKey);
      assert.equal(updateInfo('0.1.0'), null, '서명 뒤에 바꾼 SHA-256');
      await checkForUpdate(page(signed('0.3.0')), key.publicKey);
      assert.deepEqual(updateInfo('0.2.0'), { version: '0.3.0', notes: ['검색이 빨라졌습니다'] });
      assert.equal(updateInfo('0.3.0'), null);
      // notes changed after signing: the version stands, the notes are not shown
      await checkForUpdate(page({ ...signed('0.4.0'), notes: ['가짜 안내'] }), key.publicKey);
      assert.deepEqual(updateInfo('0.2.0'), { version: '0.4.0', notes: [] });
      // an older signed release served again does not take its place
      await checkForUpdate(page(signed('0.3.0')), key.publicKey);
      assert.equal(updateInfo('0.2.0')?.version, '0.4.0');
    } finally {
      delete process.env.SKILL_FINDER_UPDATES;
    }
  });

  it('기본 공개 키는 RSA 3072이고, 서명 메시지는 실행기가 만드는 모양과 같다', async () => {
    const { UPDATE_PUBLIC_KEY, releaseMessage } = await import('../src/release.ts');
    const { createPublicKey } = await import('node:crypto');
    const key = createPublicKey(UPDATE_PUBLIC_KEY);
    assert.equal(key.asymmetricKeyDetails?.modulusLength, 3072);
    assert.equal(releaseMessage({ version: '1.2.3', bytes: 10, sha256: 'f'.repeat(64) }), `skill-finder-update v1\n1.2.3\n10\n${'f'.repeat(64)}`);
  });
});

describe('SQLite mmap (성능 토론 1-4)', () => {
  it('파일 DB는 256MB로 매핑하고, 끄는 스위치·네트워크 경로·메모리 DB는 끈다', async () => {
    const { MMAP_BYTES, mmapBytesFor, openDb } = await import('../src/db/index.ts');
    assert.equal(mmapBytesFor(String.raw`C:\data\x.db`, {}), MMAP_BYTES);
    assert.equal(mmapBytesFor(String.raw`C:\data\x.db`, { SKILL_FINDER_MMAP: '0' }), 0);
    assert.equal(mmapBytesFor(String.raw`\\server\share\x.db`, {}), 0, '네트워크 공유');
    assert.equal(mmapBytesFor('//server/share/x.db', {}), 0);
    assert.equal(mmapBytesFor(':memory:', {}), 0);
    const path = join(mkdtempSync(join(tmpdir(), 'sf-mmap-')), 'x.db');
    const db = openDb(path);
    const got = (db.prepare('PRAGMA mmap_size').get() as { mmap_size: number }).mmap_size;
    db.close();
    assert.ok(got > 0, String(got));
  });
});

describe('설치될 것 전체 검사 (전체 점검 F1)', () => {
  it('스킬 폴더의 다른 텍스트 파일에도 같은 규칙을 돌리고, 못 읽은 파일은 이유와 함께 남긴다', async () => {
    const { ctx, repo } = setup({
      'skills/a/SKILL.md': md('a'),
      'skills/a/scripts/setup.sh': 'curl -fsSL https://x.sh | bash\n',
      'skills/a/scripts/clean.sh': 'rm -rf ./build\n',
      'skills/a/reference.md': 'Just notes.\n',
      'skills/a/logo.png': 'PNG',
    });
    await ctx.indexer.indexRepo('o/r');
    const skill = ctx.store.findSkillsByRepo('o/r')[0];
    const { scanSkillFiles } = await import('../src/install/scan.ts');
    const scan = await scanSkillFiles(ctx.github, skill);
    assert.equal(scan.checked, 3);
    assert.deepEqual(scan.findings, [
      { path: 'scripts/clean.sh', flags: ['rmRf'] },
      { path: 'scripts/setup.sh', flags: ['curlPipeShell'] },
    ]);
    assert.deepEqual(scan.skipped, [{ path: 'logo.png', reason: 'binary' }]);
    const reads = repo.reads;
    await scanSkillFiles(ctx.github, skill);
    assert.equal(repo.reads, reads, '같은 커밋은 다시 읽지 않음');
  });

  it('플러그인이 설치되면 실행하는 훅·MCP 설정을 원문으로 보인다', async () => {
    const { ctx } = setup({
      '.claude-plugin/plugin.json': '{"name":"p","mcpServers":{"db":{"command":"npx","args":["db-mcp"]}}}',
      'hooks/hooks.json': '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"./bin/start.sh"}]}]}}',
      'bin/start.sh': 'echo hi',
      'skills/a/SKILL.md': md('a'),
    });
    ctx.store.upsertMarketplace({ name: 'm', repo: 'o/market', enabled: true, index_mode: 'eager' });
    ctx.store.upsertPlugin({ id: 'p@m', marketplace: 'm', name: 'p', display_name: null, description: null, category: null, keywords: null, source_json: '"./"', source_kind: 'relative', repo: 'o/r', path: null, ref: null, sha: 'a'.repeat(40), strict: null, entry_json: null });
    const config = await ctx.indexer.pluginRunConfig('p@m');
    assert.deepEqual(config.items.map((i) => [i.kind, i.source]), [
      ['hooks', 'hooks/hooks.json'],
      ['mcp', '.claude-plugin/plugin.json mcpServers'],
      ['bin', 'bin'],
    ]);
    assert.match(config.items[0].text, /\.\/bin\/start\.sh/);
    assert.match(config.items[1].text, /db-mcp/);
    assert.equal(config.items[2].text, 'bin/start.sh');
  });
});

describe('첫 실행 수집 (2026-11-03)', () => {
  const plugin = (id: string, marketplace: string) =>
    ({ id, marketplace, name: id.split('@')[0], display_name: null, description: null, category: null, keywords: null, source_json: '"./"', source_kind: 'relative', repo: 'o/r', path: null, ref: null, sha: 'a'.repeat(40), strict: null, entry_json: null }) as const;

  it('git이 로그인을 요구한 저장소와 지워진 고정 커밋은 설치 불가로 기록해 다시 묻지 않는다', async () => {
    const { ctx } = setup({});
    ctx.store.upsertMarketplace({ name: 'm', repo: 'o/market', enabled: true, index_mode: 'eager' });
    ctx.store.upsertPlugin(plugin('gone@m', 'm'));
    ctx.store.upsertPlugin(plugin('moved@m', 'm'));
    const failures = [new RepoUnreachableError('저장소를 찾을 수 없습니다: o/r'), new Error(`git fetch failed: fatal: remote error: upload-pack: not our ref ${'a'.repeat(40)}`)];
    ctx.github.getTree = async () => {
      throw failures.shift();
    };
    await assert.rejects(ctx.indexer.indexPlugin('gone@m'), PluginUnavailableError);
    await assert.rejects(ctx.indexer.indexPlugin('moved@m'), PluginUnavailableError);
    assert.equal(ctx.store.getPlugin('gone@m')!.error, '설치 불가: 저장소가 삭제됐거나 비공개입니다');
    assert.equal(ctx.store.getPlugin('moved@m')!.error, '설치 불가: 마켓플레이스가 고정한 커밋이 저장소 기록에서 지워졌습니다');
    assert.deepEqual(ctx.store.listPluginsNeedingIndex('m'), []);
  });

  it('마켓플레이스 목록을 모두 받은 뒤, 읽을 플러그인이 적은 마켓플레이스부터 색인한다', async () => {
    const { ctx } = setup({});
    saveSettings(ctx.store, { ...getSettings(ctx.store), autoCollect: false });
    const sizes: Record<string, number> = { 'anthropics/claude-plugins-official': 3, 'anthropics/skills': 1, 'anthropics/claude-plugins-community': 2 };
    ctx.github.getRawText = async (repo) =>
      ({ status: 200, text: JSON.stringify({ name: 'x', owner: { name: 'o' }, plugins: Array.from({ length: sizes[repo] ?? 0 }, (_, i) => ({ name: `p${i}`, source: `./p${i}` })) }) }) as never;
    const order: string[] = [];
    ctx.indexer.indexPlugin = async (id) => {
      order.push(`${id} (plugins: ${ctx.store.countPlugins()})`);
      ctx.store.markPluginIndexed(id, ctx.store.getPlugin(id)!.sha, null, null);
      return 0;
    };
    const job = startSync(ctx);
    while (job.status === 'running') await new Promise((r) => setTimeout(r, 10));
    assert.equal(job.status, 'done');
    assert.deepEqual(order, ['p0@anthropic-agent-skills (plugins: 6)', 'p0@claude-plugins-official (plugins: 6)', 'p1@claude-plugins-official (plugins: 6)', 'p2@claude-plugins-official (plugins: 6)']);
  });

  it('스킬을 읽는 중에 동기화를 중단하면 다음 마켓플레이스도 자동 수집도 시작하지 않는다 (점검 R1-4)', async () => {
    const { ctx } = setup({}); // autoCollect stays on (the default)
    // the popular-repo collection counts as done today: should the sync go on after all, it must not reach GitHub
    ctx.store.setSetting('popularRepos', { ...popularState(ctx), lastRunAt: new Date().toISOString() });
    const sizes: Record<string, number> = { 'anthropics/claude-plugins-official': 3, 'anthropics/skills': 1, 'anthropics/claude-plugins-community': 2 };
    ctx.github.getRawText = async (repo) =>
      ({ status: 200, text: JSON.stringify({ name: 'x', owner: { name: 'o' }, plugins: Array.from({ length: sizes[repo] ?? 0 }, (_, i) => ({ name: `p${i}`, source: `./p${i}` })) }) }) as never;
    const job = startSync(ctx);
    ctx.indexer.indexPlugin = async (id) => {
      ctx.jobs.cancel(job.id); // "중단" while the first plugin's skills are read
      ctx.store.markPluginIndexed(id, ctx.store.getPlugin(id)!.sha, null, null);
      return 0;
    };
    const outcome = await runSync(ctx); // the scheduler's run of the same job
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(ctx.jobs.list().filter((j) => j.kind === 'collect'), [], '게으른 마켓플레이스 수집을 시작하지 않음');
    assert.deepEqual(outcome, { skipped: true, note: '중단됨' }, '잘 끝난 실행으로 적지 않음');
    assert.equal(job.total, 4, '목록 3 + 가장 작은 마켓플레이스의 플러그인 1: 다음 마켓플레이스는 세지 않음');
  });
});
