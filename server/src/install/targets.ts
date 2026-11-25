// Where a skills CLI install goes when other agents are ticked (feature review F9 stage 2, decision 12): the agents
// of agents.ts, whether each is set up on this PC, the folder the CLI writes for each (R1-2: for the user not always
// the one it reads), and the same-name folders an install would replace there (the CLI runs with -y, D-5, so each
// needs the confirm dialog's tick, as Claude Code's always has).
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Store } from '../db/store.ts';
import { agentDetected, AGENTS, CLAUDE_CODE, installFolders, type AgentId } from './agents.ts';
import { pathKey, scanInstalledSkills, skillFolderName, touchedAfterCopy, type ExistingSkill } from './installed.ts';

export type AgentTarget = {
  id: AgentId;
  name: string;
  /** Set up on this PC (its config folder exists); Claude Code always counts, as the app is for it. */
  detected: boolean;
  /** The skill folder an install writes for it in this scope. */
  dir: string;
  /** The other agents written to the same folder: installing for one installs for them too. */
  sharedWith: AgentId[];
};

/** `env`: what the skills CLI is given, which may move Claude Code's user folder (agents.ts claudeUserInstallDir). */
export function installTargets(scope: 'user' | 'project', projectPath: string | null, home = homedir(), env?: NodeJS.ProcessEnv): AgentTarget[] {
  const folders = installFolders(scope, scope === 'user' ? home : projectPath!, env);
  return AGENTS.map((a) => {
    const f = folders.find((x) => x.agents.some((y) => y.id === a.id))!;
    return { id: a.id, name: a.name, detected: a.id === CLAUDE_CODE || agentDetected(a, home), dir: f.dir, sharedWith: f.agents.filter((y) => y.id !== a.id).map((y) => y.id) };
  });
}

/** Agents ticked that are not set up on this PC (the page offers only those that are). */
export function undetectedAgents(agents: readonly AgentId[], home = homedir()): AgentId[] {
  return agents.filter((id) => id !== CLAUDE_CODE && !agentDetected(AGENTS.find((a) => a.id === id)!, home));
}

/**
 * The same-name folders where the install writes for the ticked agents, one per real folder (an agent's folder may
 * link to `.agents/skills`), in the folders' order (Claude Code's first): who each is, as the 설치됨 screen tells
 * (`same`: this indexed skill again). For a real folder reached through a link too, the real folder's path (R1-7).
 * Claude Code's folder under CLAUDE_CONFIG_DIR (`env`, R2-4) is not one 설치됨 reads: who is there is not told.
 */
export async function existingAgentFolders(
  store: Store,
  skillId: string,
  skillName: string,
  scope: 'user' | 'project',
  projectPath: string | null,
  agents: readonly AgentId[],
  home = homedir(),
  env?: NodeJS.ProcessEnv,
): Promise<ExistingSkill[]> {
  const folder = skillFolderName(skillName);
  const want = new Set(agents);
  const dirs = installFolders(scope, scope === 'user' ? home : projectPath!, env).filter((f) => f.agents.some((a) => want.has(a.id)));
  const present = dirs.map((d) => join(d.dir, folder)).filter((p) => existsSync(p));
  if (!present.length) return [];
  const real = async (p: string) => pathKey(await realpath(p).catch(() => p));
  const links = new Set<string>();
  for (const p of present) if ((await lstat(p).catch(() => null))?.isSymbolicLink()) links.add(p);
  // R1-7: the CLI removes a link without following it but empties a real folder: that one is replaced, so kept (F14)
  const byReal = new Map<string, string>();
  for (const path of present) {
    const key = await real(path);
    const had = byReal.get(key);
    if (had === undefined || (links.has(had) && !links.has(path))) byReal.set(key, path);
  }
  const rows = await scanInstalledSkills(store, scope, projectPath, folder, { home });
  const rowReal = await Promise.all(rows.map((r) => real(r.path)));
  const out: ExistingSkill[] = [];
  for (const [key, path] of byReal) {
    const hit = rows[rowReal.indexOf(key)];
    if (!hit) {
      out.push({ path, name: folder, same: null, change: 'unknown' });
      continue;
    }
    const same = hit.skillId == null ? null : hit.skillId === skillId;
    // R1-8: the same SKILL.md, but another file edited since the copy is not "unchanged": the install replaces it too
    const change = same && hit.change === 'same' && (await touchedAfterCopy(path)) ? 'changed' : same ? hit.change : 'unknown';
    out.push({ path, name: hit.name, same, change });
  }
  return out;
}
