// Other coding agents' skill folders (feature review 2026-11-04 F9, stage 1: shown on 설치됨, nothing installed or
// removed there). Paths are those of the bundled skills CLI (node_modules/skills/docs/agents.md, skills@1.7.6);
// test/agents.test.ts checks this table against that document. The CLI also honours CLAUDE_CONFIG_DIR, CODEX_HOME and
// XDG_CONFIG_HOME; the app reads the default places, as it always has for Claude Code. Where the CLI writes is not
// always where an agent reads (R1-2): installDir and installFolders say where an install goes, Claude Code's for the
// user under CLAUDE_CONFIG_DIR as the CLI puts it (R2-4).
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathKey } from '../util/paths.ts';

export type AgentId = 'claude-code' | 'codex' | 'cursor' | 'gemini-cli' | 'github-copilot' | 'opencode';

export type Agent = {
  /** The skills CLI's `--agent` name. */
  id: AgentId;
  name: string;
  /** Skill folder inside a project, relative to it (`/`-separated). */
  projectDir: string;
  /** Skill folder for every project, relative to the home folder. */
  globalDir: string;
  /** Present when the agent is set up on this PC (the CLI's detectInstalled), relative to the home folder. */
  detect: string;
};

export const CLAUDE_CODE: AgentId = 'claude-code';

/** Claude Code first: its folder is the one the app installs into and removes from (D#0763). */
export const AGENTS: readonly Agent[] = [
  { id: 'claude-code', name: 'Claude Code', projectDir: '.claude/skills', globalDir: '.claude/skills', detect: '.claude' },
  { id: 'codex', name: 'Codex', projectDir: '.agents/skills', globalDir: '.agents/skills', detect: '.codex' },
  { id: 'cursor', name: 'Cursor', projectDir: '.agents/skills', globalDir: '.cursor/skills', detect: '.cursor' },
  { id: 'gemini-cli', name: 'Gemini CLI', projectDir: '.agents/skills', globalDir: '.gemini/skills', detect: '.gemini' },
  { id: 'github-copilot', name: 'GitHub Copilot', projectDir: '.agents/skills', globalDir: '.copilot/skills', detect: '.copilot' },
  { id: 'opencode', name: 'OpenCode', projectDir: '.agents/skills', globalDir: '.config/opencode/skills', detect: '.config/opencode' },
];

/** The folder the CLI's "universal" agents share in a project; in each scope the CLI's own copy of a skill is here too. */
export const SHARED_SKILLS_DIR = '.agents/skills';

/**
 * The folder the skills CLI writes an agent's skill into (R1-2): its project folder in a project; for the user, its
 * own folder, except that every agent sharing `.agents/skills` in projects gets ~/.agents/skills (skills@1.7.6
 * getAgentBaseDir: its universal agents). `globalDir` stays where the agent reads.
 */
export const installDir = (a: Agent, scope: 'user' | 'project') => (scope === 'user' && a.projectDir !== SHARED_SKILLS_DIR ? a.globalDir : a.projectDir);

export type AgentRef = { id: AgentId; name: string };
export const agentRef = (a: Agent): AgentRef => ({ id: a.id, name: a.name });

/** Whether the agent is set up on this PC (its config folder exists). */
export function agentDetected(agent: Agent, home: string): boolean {
  return existsSync(join(home, ...agent.detect.split('/')));
}

/**
 * The skill folders of one scope, one entry per folder with every agent that reads it (a project's `.agents/skills`
 * is Codex's, Cursor's, Gemini CLI's, Copilot's and OpenCode's), Claude Code's first. `root`: the home folder for
 * the user scope, the project folder for the project scope. `dirOf`: each agent's folder in it (default: where it reads).
 */
export function agentFolders(
  scope: 'user' | 'project',
  root: string,
  dirOf: (a: Agent) => string = (a) => (scope === 'user' ? a.globalDir : a.projectDir),
): Array<{ dir: string; agents: Agent[] }> {
  const byDir = new Map<string, { dir: string; agents: Agent[] }>();
  for (const a of AGENTS) {
    const rel = dirOf(a);
    const dir = join(root, ...rel.split('/'));
    const key = dir.toLowerCase();
    const hit = byDir.get(key);
    if (hit) hit.agents.push(a);
    else byDir.set(key, { dir, agents: [a] });
  }
  return [...byDir.values()];
}

/** A variable of `env` as a child process reads it: on Windows in any case (a spread of process.env keeps the user's). */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * Claude Code's skill folder for the user as the skills CLI writes it (skills@1.7.6 claudeHome): <CLAUDE_CONFIG_DIR>/skills
 * when that is set, a relative one taken from the home folder (the CLI's working folder for -g, plan.ts buildSteps);
 * else ~/.claude/skills. `env`: what the CLI is given; without it this process's, for the real home only (a test's
 * home of its own is not what the machine's variable is about).
 */
export function claudeUserInstallDir(home: string, env?: NodeJS.ProcessEnv): string {
  const moved = envValue(env ?? (pathKey(home) === pathKey(homedir()) ? process.env : {}), 'CLAUDE_CONFIG_DIR')?.trim();
  return moved ? resolve(home, moved, 'skills') : join(home, '.claude', 'skills');
}

/**
 * The folders a skills CLI install writes in one scope, with every agent written there (R1-2; see installDir).
 * Claude Code's for the user is where CLAUDE_CONFIG_DIR puts it (R2-4: the CLI empties that one before it copies, so
 * that is the folder the install checks and keeps a copy of); `env` as claudeUserInstallDir takes it.
 */
export const installFolders = (scope: 'user' | 'project', root: string, env?: NodeJS.ProcessEnv) =>
  agentFolders(scope, root, (a) => installDir(a, scope)).map((f) =>
    scope === 'user' && f.agents.some((a) => a.id === CLAUDE_CODE) ? { ...f, dir: claudeUserInstallDir(root, env) } : f,
  );
