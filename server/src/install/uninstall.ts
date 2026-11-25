import { existsSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { runClaude } from '../claude/cli.ts';
import { SKILLS_CLI_PATH } from '../config.ts';
import { pathKey } from '../util/paths.ts';
import { run } from '../util/proc.ts';
import { agentFolders, CLAUDE_CODE, envValue, SHARED_SKILLS_DIR, type AgentId } from './agents.ts';
import { skillFolderName } from './installed.ts';
import type { QuarantineOutcome } from './quarantine.ts';
import { lastJsonLine } from './run.ts';

export const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SKILL_FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;

/** `quarantine`: what became of the copy kept before a skill folder went (F14); absent for plugins. */
export type UninstallResult = { ok: boolean; message: string; output: string; quarantine?: QuarantineOutcome };

/**
 * Called with the skill folder just before it is removed (F14): copies it for undo. A copy that broke stops the
 * removal (the confirm dialog said one would be kept); one not made for size or a link does not.
 */
export type KeepBeforeRemove = (target: string) => Promise<QuarantineOutcome>;

/**
 * The skill folder of `agent` in a scope and every agent that reads it (a project's `.agents/skills` is five
 * agents'), from agents.ts only (F9 stage 2: D#0763's one place, widened to the table's folders and nothing else).
 */
export function agentSkillsRoot(agent: AgentId, scope: 'user' | 'project', projectPath: string | null, home = homedir()): { dir: string; agents: AgentId[] } | null {
  const hit = agentFolders(scope, scope === 'user' ? home : projectPath!).find((f) => f.agents.some((a) => a.id === agent));
  return hit ? { dir: hit.dir, agents: hit.agents.map((a) => a.id) } : null;
}

/** `claude plugin uninstall <id> --scope <scope>`; project/local scopes run in the project folder. */
export async function uninstallPlugin(id: string, scope: 'user' | 'project' | 'local', projectPath: string | null): Promise<UninstallResult> {
  if (!PLUGIN_ID_RE.test(id)) return { ok: false, message: '플러그인 ID 형식이 올바르지 않습니다', output: '' };
  const r = await runClaude(['plugin', 'uninstall', id, '--scope', scope, '--json'], {
    cwd: scope === 'user' ? homedir() : projectPath!,
    timeoutMs: 2 * 60_000,
  });
  const res = lastJsonLine(r.stdout);
  const ok = r.exitCode === 0;
  const message = String(res?.message ?? (ok ? '플러그인을 제거했습니다' : '플러그인 제거에 실패했습니다'));
  return { ok, message, output: (r.stdout + r.stderr).slice(-4000) };
}

/**
 * Whether `skills remove` would delete nothing but `target` (R1-1). skills@1.7.6 (dist/cli.mjs 7781-8014,
 * resolveSkillsToRemove and removeCommand) works on its own spelling of the name (sanitizeName, and through it the
 * folder spelled so: removing 'my skill' took my-skill), deletes <each -a agent's folder>/<that> (with -g in the real
 * home, Claude Code's under CLAUDE_CONFIG_DIR and OpenCode's under XDG_CONFIG_HOME), and then
 * <root>/.agents/skills/<that> unless an agent it detects still has it: for a link, the folder the link leads to.
 * To be checked again on a CLI upgrade.
 */
async function cliRemovesOnly(folder: string, target: string, scope: 'user' | 'project', root: string, home: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (folder !== skillFolderName(folder)) return false;
  if (!(await lstat(target).catch(() => null))?.isDirectory()) return false; // a link (or nothing)
  if (scope === 'user') {
    if (pathKey(home) !== pathKey(homedir())) return false;
    const moved = (value: string | undefined, standard: string) => !!value && !(isAbsolute(value) && pathKey(resolve(value)) === pathKey(standard));
    if (moved(envValue(env, 'CLAUDE_CONFIG_DIR')?.trim(), join(home, '.claude')) || moved(envValue(env, 'XDG_CONFIG_HOME'), join(home, '.config'))) return false;
  }
  const shared = join(root, ...SHARED_SKILLS_DIR.split('/'), folder);
  return pathKey(shared) === pathKey(target) || !(await lstat(shared).catch(() => null));
}

/**
 * Removes one skill folder directly under an agent's skill folder of agents.ts: ~/.claude/skills or
 * <project>/.claude/skills for Claude Code (the default), the other agents' as that table has them (F9 stage 2).
 * The skills CLI goes first when it can remove nothing but this folder (R1-1); it also updates the lock file then.
 * Otherwise, or if the folder is still there (e.g. it was copied in by hand), it is deleted directly, a link only as a
 * link, after checking it is exactly one level below the skills root.
 */
export async function uninstallSkill(
  folder: string,
  scope: 'user' | 'project',
  projectPath: string | null,
  env: NodeJS.ProcessEnv,
  agent: AgentId = CLAUDE_CODE,
  home = homedir(),
  keep?: KeepBeforeRemove,
): Promise<UninstallResult> {
  if (!SKILL_FOLDER_RE.test(folder) || folder.includes('..')) return { ok: false, message: '스킬 폴더 이름이 올바르지 않습니다', output: '' };
  const place = agentSkillsRoot(agent, scope, projectPath, home);
  if (!place) return { ok: false, message: '지원하지 않는 에이전트입니다', output: '' };
  const root = resolve(place.dir);
  const target = resolve(root, folder);
  if (dirname(target) !== root) return { ok: false, message: '스킬 폴더 위치가 올바르지 않습니다', output: '' };
  if (!existsSync(target)) return { ok: false, message: '이미 없는 스킬입니다', output: '' };
  if (!existsSync(join(target, 'SKILL.md'))) return { ok: false, message: 'SKILL.md가 없는 폴더라 지우지 않았습니다', output: '' };

  // F14: a copy for undo first, while the folder is still whole
  const quarantine = keep ? await keep(target) : undefined;
  if (quarantine && !quarantine.kept && quarantine.reason === 'failed') {
    return { ok: false, message: '지우기 전에 되돌리기용 복사본을 만들지 못해 지우지 않았습니다', output: quarantine.error ?? '', quarantine };
  }

  const cliFirst = await cliRemovesOnly(folder, target, scope, scope === 'user' ? home : projectPath!, home, env);
  let output = '(skills CLI가 다른 폴더까지 지울 수 있어 이 폴더만 직접 지웠습니다. lock 파일은 그대로입니다)';
  if (cliFirst) {
    // every agent reading this folder: removing it is removing it for all of them
    const cli = await run(process.execPath, [SKILLS_CLI_PATH, 'remove', folder, ...place.agents.flatMap((a) => ['-a', a]), '-y', ...(scope === 'user' ? ['-g'] : [])], {
      cwd: scope === 'user' ? home : projectPath!,
      env,
      timeoutMs: 2 * 60_000,
    }).catch((err) => ({ exitCode: -1, stdout: '', stderr: String(err), timedOut: false }));
    output = (cli.stdout + cli.stderr).slice(-4000);
  }

  const left = await lstat(target).catch(() => null);
  if (left) {
    // A symlinked skill: remove the link, never what it points to.
    if (left.isSymbolicLink()) await rm(target, { force: true });
    else await rm(target, { recursive: true, force: true });
    if (cliFirst) output += '\n(skills CLI가 지우지 않은 폴더를 직접 삭제했습니다)';
  }
  const gone = !(await lstat(target).catch(() => null));
  return { ok: gone, message: gone ? '스킬을 삭제했습니다' : '스킬 폴더를 지우지 못했습니다', output, ...(quarantine ? { quarantine } : {}) };
}
