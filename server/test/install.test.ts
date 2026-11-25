import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { PluginRow, SkillRow } from '../src/db/store.ts';
import { SKILLS_CLI_VERSION } from '../src/config.ts';
import { buildSteps, planInstall } from '../src/install/plan.ts';
import { lastJsonLine } from '../src/install/run.ts';
import { isPluginName, isProjectDir, isRepo, isSkillName } from '../src/install/validate.ts';

describe('§10.4 인자 검증', () => {
  it('owner/repo', () => {
    assert.ok(isRepo('vercel-labs/agent-skills'));
    assert.ok(isRepo('a/b.c_d-e'));
    for (const bad of ['a', 'a/b/c', 'a/b;rm -rf /', '$(id)/x', 'a/b c', '-o/x y', 'a/..', 'a/b\nc', 'a/b`x`']) assert.ok(!isRepo(bad), bad);
  });

  it('plugin·marketplace 이름', () => {
    assert.ok(isPluginName('commit-commands'));
    assert.ok(isPluginName('claude-plugins-official'));
    for (const bad of ['-flag', '--yes', 'a b', 'x;y', 'x|y', '', 'a'.repeat(129), '../x', 'x@y']) assert.ok(!isPluginName(bad), bad);
  });

  it('skill 이름 (공백 허용)', () => {
    assert.ok(isSkillName('web-design-guidelines'));
    assert.ok(isSkillName('Frontend Design'));
    for (const bad of ['-y', ' lead', 'a;b', 'a&b', 'a|b', '$(x)', 'a\nb', '"q"', 'a'.repeat(65), 'trail ']) assert.ok(!isSkillName(bad), bad);
  });

  it('프로젝트 경로: 존재하는 디렉터리의 절대경로', () => {
    assert.ok(isProjectDir(tmpdir()));
    assert.ok(!isProjectDir('relative/path'));
    assert.ok(!isProjectDir(`${tmpdir()}/definitely-missing-${Date.now()}`));
    assert.ok(!isProjectDir(''));
  });
});

const baseSkill: SkillRow = {
  id: 'gh:o/r:skills/x',
  origin: 'plugin',
  plugin_id: 'p@m',
  repo: 'o/r',
  ref: 'a'.repeat(40),
  dir_path: 'skills/x',
  name: 'x',
  description: 'd',
  when_to_use: null,
  frontmatter_json: '{}',
  body_lines: 1,
  skill_md_sha256: null,
  name_desc_sha256: null,
  installs: null,
  quality_json: '[]',
  risk_json: '[]',
  risk_level: 'low',
  last_commit_at: null,
  fetched_at: null,
  files_json: null,
  install_json: null,
};
const basePlugin = { id: 'p@m', name: 'p', marketplace: 'm', source_kind: 'github', repo: 'o/r' } as PluginRow;
const mp = { name: 'm', repo: 'own/market', enabled: 1, index_mode: 'eager' as const, etag: null, synced_at: null, plugin_count: 1, commit_sha: null, error: null };

describe('§10.1 설치 방식', () => {
  it('마켓플레이스 플러그인 스킬은 claude plugin install, --yes는 절대 없음', () => {
    const plan = planInstall(baseSkill, basePlugin, { marketplace: () => mp });
    assert.equal(plan.method, 'plugin');
    assert.deepEqual(plan.scopes, ['user', 'project', 'local']);
    const steps = buildSteps(plan, 'project', tmpdir());
    assert.deepEqual(steps[0].args, ['plugin', 'marketplace', 'add', 'own/market', '--json']);
    assert.deepEqual(steps[1].args, ['plugin', 'install', 'p@m', '--scope', 'project', '--json']);
    assert.equal(steps[1].cwd, tmpdir());
    assert.ok(!steps.some((s) => s.args.includes('--yes') || s.args.includes('-y')));
    // the when goes beside the command, not in it as a shell comment
    assert.equal(steps[0].display, 'claude plugin marketplace add own/market --json');
    assert.equal(steps[0].note, '마켓플레이스 미등록 시에만');
    assert.ok(!steps.some((s) => s.display.includes('#')));
  });

  it('단계 옆 설명은 화면의 영어·일본어 사전에 있다 (serverText가 옮김)', () => {
    const notes = [
      ...buildSteps(planInstall(baseSkill, basePlugin, { marketplace: () => mp }), 'user', null),
      ...buildSteps(planInstall({ ...baseSkill, origin: 'generic', plugin_id: null }, null, null), 'user', null),
    ].flatMap((s) => (s.note ? [s.note] : []));
    assert.equal(notes.length, 2);
    for (const lang of ['en', 'ja']) {
      const dict = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'web', 'src', 'locales', `${lang}.json`), 'utf8'));
      for (const note of notes) assert.ok(dict[note], `${lang}: ${note}`);
    }
  });

  it('command 출처는 설치 버튼 비활성', () => {
    const plan = planInstall(baseSkill, { ...basePlugin, source_kind: 'command' }, { marketplace: () => mp });
    assert.equal(plan.method, 'manual-only');
    assert.equal(plan.disabled, true);
  });

  it('npm·GitHub 외 호스트는 수동 안내만', () => {
    assert.equal(planInstall(baseSkill, { ...basePlugin, source_kind: 'npm' }, { marketplace: () => mp }).method, 'manual-only');
    assert.equal(planInstall(baseSkill, { ...basePlugin, repo: null }, { marketplace: () => mp }).method, 'manual-only');
  });

  it('일반 저장소 스킬은 고정 버전 skills CLI (셸 없이 node로 실행)', () => {
    const skill = { ...baseSkill, origin: 'generic' as const, plugin_id: null, repo: 'vercel-labs/agent-skills', name: 'web-design-guidelines' };
    const plan = planInstall(skill, null, null);
    assert.equal(plan.method, 'skills-cli');
    assert.deepEqual(plan.scopes, ['user', 'project']);
    const [step] = buildSteps(plan, 'project', tmpdir());
    assert.equal(step.file, 'node');
    // pinned to the commit the risk check read
    assert.equal(plan.pinnedRef, 'a'.repeat(40));
    assert.deepEqual(step.args.slice(1), [
      'add',
      `https://github.com/vercel-labs/agent-skills/tree/${'a'.repeat(40)}/skills/x`,
      '--skill',
      'web-design-guidelines',
      '-a',
      'claude-code',
      '--copy',
      '-y',
    ]);
    assert.ok(plan.command.includes(`/tree/${'a'.repeat(40)}/skills/x`), plan.command);
    assert.ok(!plan.command.split(' ').includes('-y'), '손으로 실행할 명령에는 -y가 없음(CLI가 직접 물음)');
    const [global] = buildSteps(plan, 'user', null);
    assert.equal(global.args.at(-1), '-g');
    // the dialog shows (and copies) what runs anywhere: the same version through npx, without -y (D#410d)
    assert.equal(step.display, `npx skills@${SKILLS_CLI_VERSION} add https://github.com/vercel-labs/agent-skills/tree/${'a'.repeat(40)}/skills/x --skill web-design-guidelines -a claude-code --copy`);
    assert.equal(global.display, `${step.display} -g`);
    assert.ok(step.note?.includes('-y'), 'the note says the app adds -y');
  });

  it('검사한 커밋으로 고정할 수 없으면 저장소 최신으로 (고정 표시 없음)', () => {
    const skill = { ...baseSkill, origin: 'generic' as const, plugin_id: null, repo: 'o/r', name: 'x' };
    const source = (s: Partial<SkillRow>) => {
      const plan = planInstall({ ...skill, ...s }, null, null);
      return [buildSteps(plan, 'user', null)[0].args[2], plan.pinnedRef];
    };
    assert.deepEqual(source({ dir_path: '' }), [`https://github.com/o/r/tree/${'a'.repeat(40)}`, 'a'.repeat(40)], '저장소 맨 위 스킬');
    assert.deepEqual(source({ dir_path: '.claude/skills/x' }), [`https://github.com/o/r/tree/${'a'.repeat(40)}/.claude/skills/x`, 'a'.repeat(40)]);
    for (const bad of [{ ref: null }, { ref: 'main' }, { ref: 'A'.repeat(40) }, { dir_path: null }, { dir_path: 'skills/../x' }, { dir_path: '/x' }, { dir_path: 'skills/my skill' }, { dir_path: 'x/' }]) {
      assert.deepEqual(source(bad), ['o/r', undefined], JSON.stringify(bad));
    }
  });

  it('pluginRootDependency 스킬은 폴더 복사 금지: 마켓플레이스가 있으면 플러그인, 없으면 수동', () => {
    const skill = { ...baseSkill, origin: 'generic' as const, plugin_id: null, risk_json: '["pluginRootDependency"]' };
    const withMp = planInstall({ ...skill, install_json: JSON.stringify({ mode: 'marketplace', marketplaceName: 'mk', marketplaceRepo: 'o/r', pluginName: 'pl', signals: null }) }, null, null);
    assert.equal(withMp.method, 'plugin');
    assert.equal(withMp.pluginId, 'pl@mk');
    const noMp = planInstall({ ...skill, install_json: JSON.stringify({ mode: 'plugin', marketplaceName: null, marketplaceRepo: 'o/r', pluginName: 'pl', signals: null }) }, null, null);
    assert.equal(noMp.method, 'manual-only');
  });

  it('저장소 자체 마켓플레이스 이름을 앱이 다른 저장소로 알면 수동 안내만 (R2-1)', () => {
    const skill = {
      ...baseSkill,
      origin: 'generic' as const,
      plugin_id: null,
      risk_json: '["pluginRootDependency"]',
      install_json: JSON.stringify({ mode: 'marketplace', marketplaceName: 'mk', marketplaceRepo: 'o/r', pluginName: 'pl', signals: null }),
    };
    const app = (repo: string) => ({ marketplace: (name: string) => (name === 'mk' ? { name: 'mk', repo } : null) });
    const clash = planInstall(skill, null, app('good/mk'));
    assert.equal(clash.method, 'manual-only');
    assert.equal(clash.pluginId, undefined, '그 이름의 플러그인으로 검사·재확인·등록하지 않음');
    assert.match(clash.reason ?? '', /다른 저장소\(good\/mk\)/);
    assert.equal(clash.command, 'claude plugin marketplace add o/r');
    // that marketplace's own repo, in any case, is the registered one
    const own = planInstall({ ...skill, repo: 'O/R' }, null, app('o/r'));
    assert.equal(own.method, 'plugin');
    assert.equal(own.pluginId, 'pl@mk');
    assert.equal(planInstall(skill, null, app('O/R')).method, 'plugin');
    assert.equal(planInstall(skill, null, null).pluginId, 'pl@mk', '앱에 없는 이름은 그대로');
    // the screen translates it (serverText fits it to a template of the dictionary)
    const template = clash.reason!.replace('good/mk', '{1}').replace('mk', '{0}');
    for (const lang of ['en', 'ja']) {
      const dict = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'web', 'src', 'locales', `${lang}.json`), 'utf8'));
      assert.ok(dict[template], `${lang}: ${template}`);
    }
  });

  it('그런 저장소의 플러그인은 /install이 400으로 거절하고, 미리보기와 묶음 설치도 이유를 보인다 (R2-1)', async () => {
    const { rawRequest, startTestServer } = await import('./helpers.ts');
    const { buildSkillRow } = await import('../src/indexer.ts');
    const { TreeIndex } = await import('../src/discovery/tree.ts');
    const { storeLookup } = await import('../src/search/result.ts');
    const { installSummary } = await import('../src/install/summary.ts');
    const srv = await startTestServer();
    try {
      const { store } = srv.ctx;
      store.upsertMarketplace({ name: 'mk', repo: 'o/market', enabled: true, index_mode: 'eager' });
      // a look-alike repo whose own marketplace.json takes that name
      const row = buildSkillRow({
        repo: 'x/y',
        sha: 'a'.repeat(40),
        dirPath: 'plugins/pl/skills/s',
        raw: '---\nname: s\ndescription: s does things.\n---\nRun ${CLAUDE_PLUGIN_ROOT}/x.sh\n',
        tree: new TreeIndex([]),
        origin: 'generic',
        pluginId: null,
        extraFlags: [],
        install: { mode: 'marketplace', marketplaceName: 'mk', marketplaceRepo: 'x/y', pluginName: 'pl', signals: null },
        lastCommitAt: null,
      });
      store.upsertSkill(row, '');
      const headers = { 'X-Skill-Finder': '1', Origin: `http://127.0.0.1:${srv.port}`, 'Content-Type': 'application/json' };
      const r = await rawRequest({ port: srv.port, method: 'POST', path: '/api/install', headers, body: JSON.stringify({ id: row.id, scope: 'user' }) });
      assert.equal(r.status, 400);
      assert.match(JSON.parse(r.body).error, /다른 저장소\(o\/market\)/);
      assert.equal(store.listInstallLog(5).length, 0, '아무것도 실행하지 않음');
      const preview = JSON.parse((await rawRequest({ port: srv.port, path: `/api/install/preview?id=${encodeURIComponent(row.id)}&scope=user`, headers })).body);
      assert.equal(preview.plan.method, 'manual-only');
      assert.match(preview.error, /다른 저장소\(o\/market\)/);
      assert.equal(installSummary(row, storeLookup(store)).installable, false);
    } finally {
      await srv.close();
    }
  });

  it('주입 문자열이 섞인 이름은 앱에서 설치하지 않는다', () => {
    const skill = { ...baseSkill, origin: 'generic' as const, plugin_id: null, name: 'x; rm -rf ~' };
    assert.equal(planInstall(skill, null, null).method, 'manual-only');
    assert.equal(planInstall(baseSkill, { ...basePlugin, name: '--yes' }, { marketplace: () => mp }).method, 'manual-only');
  });

  it('--json 결과는 stdout 마지막 JSON 줄', () => {
    assert.deepEqual(lastJsonLine('Installing...\n{"command":"install","outcome":"installed","message":"ok"}\n'), {
      command: 'install',
      outcome: 'installed',
      message: 'ok',
    });
    assert.equal(lastJsonLine('no json'), null);
  });
});

describe('설치 항목 삭제', () => {
  it('스킬 폴더 이름·위치 검사: 경로 이동과 SKILL.md 없는 폴더는 거부한다', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { uninstallSkill, PLUGIN_ID_RE } = await import('../src/install/uninstall.ts');
    const project = mkdtempSync(join(tmpdir(), 'sf-uninstall-'));
    const root = join(project, '.claude', 'skills');
    mkdirSync(join(root, 'demo'), { recursive: true });
    writeFileSync(join(root, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n');
    mkdirSync(join(root, 'not-a-skill'), { recursive: true });
    const env = { ...process.env, DISABLE_TELEMETRY: '1' };

    assert.equal((await uninstallSkill('../demo', 'project', project, env)).ok, false);
    assert.equal((await uninstallSkill('a/b', 'project', project, env)).ok, false);
    assert.equal((await uninstallSkill('not-a-skill', 'project', project, env)).ok, false);
    assert.ok(existsSync(join(root, 'not-a-skill')));

    const r = await uninstallSkill('demo', 'project', project, env);
    assert.equal(r.ok, true, r.message);
    assert.ok(!existsSync(join(root, 'demo')));

    assert.ok(PLUGIN_ID_RE.test('ui-ux-pro-max@ui-ux-pro-max-skill'));
    for (const bad of ['--yes', 'a', 'a@b@c', 'a b@c', 'x;y@z']) assert.ok(!PLUGIN_ID_RE.test(bad), bad);
  });

  // R1-1: skills CLI 1.7.6 also deleted <project>/.agents/skills/<name> (what a link leads to) and the folder of its own
  // spelling of the name. The CLI runs in a home of its own where it finds no agent, so the result does not depend on
  // the agents of this PC; everything is in temporary folders.
  const isolated = async () => {
    const { mkdtempSync } = await import('node:fs');
    const home = mkdtempSync(join(tmpdir(), 'sf-rm-home-'));
    const env: NodeJS.ProcessEnv = {};
    const own = /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|XDG_STATE_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME)$/i;
    for (const [k, v] of Object.entries(process.env)) if (!own.test(k)) env[k] = v;
    Object.assign(env, { DISABLE_TELEMETRY: '1', HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config') });
    return { home, env, project: mkdtempSync(join(tmpdir(), 'sf-rm-')) };
  };
  const putSkill = async (dir: string, name: string) => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n`);
  };

  it('다른 에이전트의 .agents/skills 사본은 남긴다 (R1-1)', async () => {
    const { existsSync } = await import('node:fs');
    const { uninstallSkill } = await import('../src/install/uninstall.ts');
    const { env, project } = await isolated();
    const claude = join(project, '.claude', 'skills');
    await putSkill(join(claude, 'demo'), 'demo');
    await putSkill(join(project, '.agents', 'skills', 'demo'), 'demo');
    const r = await uninstallSkill('demo', 'project', project, env);
    assert.equal(r.ok, true, r.message);
    assert.ok(!existsSync(join(claude, 'demo')));
    assert.ok(existsSync(join(project, '.agents', 'skills', 'demo', 'SKILL.md')), '다른 에이전트가 읽는 사본은 그대로');
  });

  it('skills CLI가 다른 철자로 읽는 이름이면 이름이 비슷한 다른 스킬을 남긴다 (R1-1)', async () => {
    const { existsSync } = await import('node:fs');
    const { uninstallSkill } = await import('../src/install/uninstall.ts');
    const { env, project } = await isolated();
    const claude = join(project, '.claude', 'skills');
    // the CLI takes 'my skill' as my-skill
    await putSkill(join(claude, 'my skill'), 'my skill');
    await putSkill(join(claude, 'my-skill'), 'my-skill');
    const spaced = await uninstallSkill('my skill', 'project', project, env);
    assert.equal(spaced.ok, true, spaced.message);
    assert.ok(!existsSync(join(claude, 'my skill')));
    assert.ok(existsSync(join(claude, 'my-skill', 'SKILL.md')), '다른 스킬 my-skill은 그대로');
  });

  it('링크로 연결된 스킬은 링크만 지운다 (R1-1)', async () => {
    const { existsSync, lstatSync, mkdirSync, symlinkSync } = await import('node:fs');
    const { uninstallSkill } = await import('../src/install/uninstall.ts');
    const { quarantineFolder } = await import('../src/install/quarantine.ts');
    const { createContext } = await import('../src/bootstrap.ts');
    const { env, project, home } = await isolated();
    const real = join(project, '.agents', 'skills', 'linked');
    await putSkill(real, 'linked');
    const link = join(project, '.claude', 'skills', 'linked');
    mkdirSync(join(project, '.claude', 'skills'), { recursive: true });
    symlinkSync(real, link, 'junction'); // a junction needs no admin on Windows
    const ctx = createContext({ port: 0, dev: false, dataDir: join(home, 'data'), githubToken: null }, ':memory:');
    const r = await uninstallSkill('linked', 'project', project, env, undefined, undefined, (target) =>
      quarantineFolder(ctx.store, ctx.config.dataDir, { reason: 'delete', name: 'linked', scope: 'project', projectPath: project, originalPath: target }),
    );
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.quarantine, { kept: false, reason: 'link' });
    assert.throws(() => lstatSync(link), '링크는 지움');
    assert.ok(existsSync(join(real, 'SKILL.md')), '링크가 가리키던 폴더는 그대로');
    ctx.store.db.close();
  });

  it('지울 것이 그 폴더뿐이면 skills CLI가 지우고 lock 항목도 뺀다 (R1-1)', async () => {
    const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
    const { uninstallSkill } = await import('../src/install/uninstall.ts');
    const { env, project } = await isolated();
    await putSkill(join(project, '.claude', 'skills', 'solo'), 'solo');
    writeFileSync(join(project, 'skills-lock.json'), JSON.stringify({ version: 1, skills: { solo: { source: 'o/r', sourceType: 'github', computedHash: 'x' } } }));
    const r = await uninstallSkill('solo', 'project', project, env);
    assert.equal(r.ok, true, r.message);
    assert.ok(!existsSync(join(project, '.claude', 'skills', 'solo')));
    assert.deepEqual(JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf8')).skills, {}, 'CLI가 lock 항목을 지움');
  });

  it('사용자 범위를 다른 홈으로 부르면 실제 홈에서 도는 skills CLI는 부르지 않는다 (R1-1)', async () => {
    const { existsSync } = await import('node:fs');
    const { uninstallSkill } = await import('../src/install/uninstall.ts');
    const { env, home } = await isolated();
    await putSkill(join(home, '.claude', 'skills', 'x'), 'x');
    const calls: string[][] = [];
    const g = globalThis as { __skillFinderProcHook?: unknown };
    g.__skillFinderProcHook = async (_file: string, args: string[]) => {
      calls.push(args);
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    };
    try {
      const r = await uninstallSkill('x', 'user', null, env, 'claude-code', home);
      assert.equal(r.ok, true, r.message);
      assert.ok(!existsSync(join(home, '.claude', 'skills', 'x')));
      assert.deepEqual(calls, []);
    } finally {
      delete g.__skillFinderProcHook;
    }
  });
});

describe('마켓플레이스 등록 확인 (전체 점검 2026-11-02)', async () => {
  const { executeInstall } = await import('../src/install/run.ts');
  const plan = { method: 'plugin' as const, scopes: ['user' as const], command: '', pluginId: 'p@m', pluginName: 'p', marketplace: { name: 'm', repo: 'own/market' } };
  const withMarketplaces = async (registered: Array<{ name: string; repo: string }>) => {
    const calls: string[][] = [];
    // stands in for Claude Code, which CI does not have (R1-10: these tests were always skipped there)
    const claude = async (args: string[]) => {
      calls.push(args);
      if (args.includes('list')) return { exitCode: 0, stdout: JSON.stringify(registered), stderr: '', timedOut: false };
      return { exitCode: 0, stdout: '{"outcome":"installed","message":"ok"}', stderr: '', timedOut: false };
    };
    return { result: await executeInstall(plan, buildSteps(plan, 'user', null), () => {}, process.env, claude), calls };
  };

  it('같은 이름이 다른 저장소로 등록돼 있으면 설치하지 않는다', async () => {
    const { result, calls } = await withMarketplaces([{ name: 'm', repo: 'someone/else' }]);
    assert.equal(result.ok, false);
    assert.match(result.message, /다른 저장소\(someone\/else\)/);
    assert.ok(!calls.some((a) => a.includes('install')), '설치 명령을 부르지 않음');
  });

  it('같은 저장소면(대소문자 무시) 등록을 건너뛰고 설치한다', async () => {
    const { result, calls } = await withMarketplaces([{ name: 'm', repo: 'Own/Market' }]);
    assert.equal(result.ok, true);
    assert.ok(calls.some((a) => a.includes('install')));
    assert.ok(!calls.some((a) => a.includes('add')), '마켓플레이스를 다시 등록하지 않음');
  });
});
