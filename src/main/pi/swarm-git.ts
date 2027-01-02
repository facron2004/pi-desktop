/** Git lifecycle in the generated Pi extension. Each lead owns one integration
 * checkout. Only merges queue behind each other, never worker turns or commits. */

export interface SwarmDiffStat {
  files: number
  insertions: number
  deletions: number
}

export interface SwarmTeamSummary {
  mode: 'git' | 'folder'
  base?: string
  targetLabel?: string
  orchestratorHead?: string
  integratedHead?: string
  unmergedCount?: number
  conflictCount?: number
}

export interface SwarmTree {
  path: string
  branch: string
  cwd: string
  head: string
  start: string
  commit?: string
  workerName?: string
  unmerged?: boolean
  resolving?: boolean
  conflictBase?: string
  readOnly?: boolean
  conflict?: boolean
  diffStat?: SwarmDiffStat
  mergedCommits?: string[]
}

export interface SwarmAddTreeOptions {
  base?: 'start' | 'orchestrator'
  readOnly?: boolean
  workerName?: string
}

export interface SwarmRetireTreeResult {
  removed: boolean
  retainedPath?: string
  warning?: string
}

export interface SwarmSyncTreeResult {
  synced: boolean
  head: string
  reason?: string
}

export interface SwarmRevertWorkerResult {
  reverted: number
  orchestratorHead: string
  message: string
}

export interface SwarmPruneOrphansOptions {
  minAgeMs?: number
}

export interface SwarmPruneOrphansResult {
  removed: string[]
  skipped: string[]
}

export const swarmGitSource = String.raw`
import { lstatSync as swarmGitLstatSync, readFileSync as swarmGitReadFileSync, readdirSync as swarmGitReaddirSync } from 'node:fs';

function hasFileReader() {
  return typeof swarmGitReadFileSync === 'function' || typeof readFileSync === 'function';
}

function readTextIfPresent(filePath) {
  const reader = typeof swarmGitReadFileSync === 'function' ? swarmGitReadFileSync
    : typeof readFileSync === 'function' ? readFileSync : undefined;
  if (!reader) return undefined;
  try { return reader(filePath, 'utf8'); } catch { return undefined; }
}

function readDirSafe(dirPath) {
  const reader = typeof swarmGitReaddirSync === 'function' ? swarmGitReaddirSync
    : typeof readdirSync === 'function' ? readdirSync : undefined;
  if (!reader) return [];
  try { return reader(dirPath, { withFileTypes: true }); } catch { return []; }
}

function dirMtimeMs(dirPath) {
  const statter = typeof swarmGitLstatSync === 'function' ? swarmGitLstatSync
    : typeof lstatSync === 'function' ? lstatSync : undefined;
  if (!statter) return undefined;
  try { return statter(dirPath).mtimeMs; } catch { return undefined; }
}

const DEFAULT_ORPHAN_MIN_AGE_MS = 30_000;

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (typeof process?.kill !== 'function') return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM indicates the process exists under another user/privilege boundary.
    return error?.code !== 'ESRCH';
  }
}

function normalizeFsPath(target) {
  let resolved;
  try { resolved = realpathSync.native(target); } catch { resolved = path.resolve(target); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideDir(parentDir, childPath) {
  const rel = path.relative(normalizeFsPath(parentDir), normalizeFsPath(childPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Wait for every parallel git child to exit before propagating an error so no
// orphaned git.exe keeps a directory handle open on Windows after rejection.
async function awaitAllGit(promises) {
  const settled = await Promise.allSettled(promises);
  for (const entry of settled) {
    if (entry.status === 'rejected') throw entry.reason;
  }
  return settled.map(entry => entry.value);
}

function git(cwd, ...args) {
  return new Promise((resolve, reject) => {
    const options = { cwd, windowsHide: true, timeout: 120000, maxBuffer: 4194304 };
    if (process.env && Object.keys(process.env).length > 0) {
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/^(?:LC_ALL|LANGUAGE|LC_MESSAGES)$/i.test(key)) delete env[key];
      }
      env.LC_MESSAGES = 'C';
      options.env = env;
    }
    execFile('git', args, options,
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(new Error((stderr.trim() || stdout.trim() || error.message).slice(-4000)), { code: error.code }));
        else resolve(stdout.trimEnd());
      }).stdin?.end();
  });
}

function resolveGitDirFast(folder) {
  if (process.env?.GIT_DIR || !hasFileReader()) return undefined;
  const dotGit = path.join(folder, '.git');
  if (existsSync(path.join(dotGit, 'HEAD'))) return dotGit;
  const content = readTextIfPresent(dotGit);
  const match = content && /^gitdir:\s*(.+)$/m.exec(content);
  return match ? path.resolve(folder, match[1].trim()) : undefined;
}

async function resolveGitDir(folder) {
  const fast = resolveGitDirFast(folder);
  if (fast) return fast;
  return git(folder, 'rev-parse', '--absolute-git-dir');
}

function readLooseRef(gitCommonDir, refName) {
  if (!gitCommonDir || !refName || !refName.startsWith('refs/')) return undefined;
  const text = readTextIfPresent(path.join(gitCommonDir, ...refName.split('/')));
  const sha = text?.trim();
  return sha && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

async function readTreeHead(team, tree) {
  if (team?.gitCommonDir && tree?.branch) {
    const gitDir = resolveGitDirFast(tree.path);
    const headFile = gitDir ? readTextIfPresent(path.join(gitDir, 'HEAD'))?.trim() : undefined;
    if (headFile === 'ref: refs/heads/' + tree.branch) {
      const sha = readLooseRef(team.gitCommonDir, 'refs/heads/' + tree.branch);
      if (sha) return sha;
    }
  }
  return git(tree.path, 'rev-parse', 'HEAD');
}

// Disable whitespace warnings when checking diffs so benign trailing spaces or
// CRLF differences never block Swarm resolution/integration while real leftover
// conflict markers (<<<<<<< / ======= / >>>>>>>) are still caught natively.
const CONFLICT_CHECK_CONFIG = 'core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab,-indent-with-non-tab,-tab-in-indent,-cr-at-eol';

async function checkConflictMarkers(cwd, ...diffArgs) {
  await git(cwd, '-c', CONFLICT_CHECK_CONFIG, 'diff', '--check', ...diffArgs);
}

function parseShortstat(text) {
  if (typeof text !== 'string') return undefined;
  const files = /(\d+)\s+files?\s+changed/.exec(text);
  if (!files) return undefined;
  const ins = /(\d+)\s+insertions?\(\+\)/.exec(text);
  const del = /(\d+)\s+deletions?\(-\)/.exec(text);
  return {
    files: Number(files[1]),
    insertions: ins ? Number(ins[1]) : 0,
    deletions: del ? Number(del[1]) : 0
  };
}

async function resolveIdentityArgs(root) {
  if (process.env?.GIT_AUTHOR_NAME && process.env?.GIT_AUTHOR_EMAIL &&
      process.env?.GIT_COMMITTER_NAME && process.env?.GIT_COMMITTER_EMAIL) {
    return [];
  }
  const configured = await optionalRef(root, 'config', '--get-regexp', '^user\\.(name|email)$');
  const hasName = Boolean(process.env?.GIT_AUTHOR_NAME && process.env?.GIT_COMMITTER_NAME) ||
    Boolean(configured && /^user\.name\s+\S/m.test(configured));
  const hasEmail = Boolean(process.env?.GIT_AUTHOR_EMAIL && process.env?.GIT_COMMITTER_EMAIL) ||
    Boolean(configured && /^user\.email\s+\S/m.test(configured));
  const args = [];
  if (!hasName) args.push('-c', 'user.name=Swarm');
  if (!hasEmail) args.push('-c', 'user.email=swarm@localhost');
  return args;
}

async function ensureIdentityArgs(team) {
  if (!team) return ['-c', 'user.name=Swarm', '-c', 'user.email=swarm@localhost'];
  if (team.identityChecked) return team.identityArgs;
  if (!team.identityPromise) {
    const pending = resolveIdentityArgs(team.root).then(resolved => {
      team.identityArgs = resolved;
      team.identityChecked = true;
      return resolved;
    }).finally(() => {
      if (team.identityPromise === pending) team.identityPromise = undefined;
    });
    team.identityPromise = pending;
  }
  return team.identityPromise;
}

// Run an internal commit without an upfront git-config spawn. If identity is
// unset, populate fallback Swarm identity once and retry the atomic commit.
async function gitCommitWrite(team, cwd, ...args) {
  const alreadyChecked = Boolean(team?.identityChecked);
  const identity = Array.isArray(team?.identityArgs) ? team.identityArgs : [];
  try {
    const out = await git(cwd, '-c', 'commit.gpgsign=false', ...identity, ...args);
    if (team && !team.identityChecked && !team.identityPromise) team.identityChecked = true;
    return out;
  } catch (error) {
    if (!team || alreadyChecked) throw error;
    const resolved = await ensureIdentityArgs(team);
    if (!resolved.length) throw error;
    return git(cwd, '-c', 'commit.gpgsign=false', ...resolved, ...args);
  }
}

async function inspectTree(tree, requireClean = true, unborn = false) {
  const lines = (await git(tree.path, 'status', '--porcelain=v2', '--branch', '-z',
    '--untracked-files=normal', '--ignore-submodules=none')).split('\0');
  const head = lines[0].slice('# branch.oid '.length);
  if ((unborn ? head !== '(initial)' : !/^[0-9a-f]{40,64}$/.test(head)) ||
      lines[1] !== '# branch.head ' + tree.branch) {
    throw new Error('Expected branch ' + tree.branch + ' at ' + tree.path + '.');
  }
  const dirty = lines.some(line => line && !line.startsWith('# '));
  const unmerged = lines.some(line => line.startsWith('u '));
  if (dirty && requireClean) throw new Error('Uncommitted changes in ' + tree.path + '. Nothing was discarded.');
  return { head, dirty, unmerged };
}

async function addTree(team, name, options = {}) {
  const branch = team.prefix + '/' + name;
  const folder = path.join(team.dir, name);
  const baseMode = options?.base ?? 'orchestrator';
  const startCommit = baseMode === 'start' || !team.orchestrator ? team.base : team.orchestrator.head;
  await git(team.root, 'worktree', 'add', '--no-track', '-b', branch, '--', folder, startCommit);
  const cwd = path.join(folder, team.subdir);
  const tree = {
    path: folder,
    branch,
    cwd,
    head: startCommit,
    start: startCommit,
    workerName: options?.workerName,
    readOnly: options?.readOnly === true ? true : undefined,
    conflict: false,
    diffStat: undefined,
    mergedCommits: []
  };
  team.trees.push(tree);
  if (team.unborn && team.subdir) mkdirSync(cwd, { recursive: true });
  if (path.relative(folder, realpathSync.native(cwd)) !== team.subdir) {
    throw new Error('The project folder does not resolve inside ' + folder);
  }
  return tree;
}

// Only a missing ref (or detached HEAD) is an expected negative result.
// Preserve errors such as a missing Git executable or an inaccessible repo.
async function optionalRef(cwd, ...args) {
  try { return await git(cwd, ...args); }
  catch (error) {
    if (error.code !== 1) throw error;
    return undefined;
  }
}

async function resolveTarget(root) {
  let ref = 'refs/heads/main';
  let base = await optionalRef(root, 'rev-parse', '--verify', '--quiet', ref + '^{commit}');
  if (!base) {
    ref = await optionalRef(root, 'symbolic-ref', '--quiet', 'HEAD') ?? 'HEAD';
    if (ref !== 'HEAD' && !ref.startsWith('refs/heads/')) throw new Error('Expected a local branch.');
    base = await optionalRef(root, 'rev-parse', '--verify', '--quiet', ref + '^{commit}');
  }
  const branch = ref === 'HEAD' ? '(detached)' : ref.slice('refs/heads/'.length);
  const label = ref === 'HEAD' ? 'detached HEAD' : branch;
  if (base) return { ref, branch, label, base, unborn: false };
  if (ref === 'HEAD') throw new Error('Cannot resolve detached HEAD.');
  // A linked worktree needs a commit. Seed only the team's private branches,
  // without reading the user's index or advancing their unborn branch.
  const empty = await git(root, 'mktree');
  base = await git(root, '-c', 'commit.gpgsign=false', '-c', 'user.name=Swarm', '-c', 'user.email=swarm@localhost',
    'commit-tree', empty, '-m', 'Swarm: empty starting point');
  return { ref, branch, label, base, unborn: true };
}

// Detect both ordinary checkouts and linked worktrees before starting Git.
// A Git failure inside a checkout must not silently redirect writes to it.
function hasGitWorkspace(root) {
  if (process.env?.GIT_DIR) return true;
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

const sharedFolderNotice = 'Shared folder. Workers edit files directly. Assign separate files to concurrent workers and delegate verification. No Git integration is needed.';

async function createTeam(cwd) {
  const root = realpathSync.native(cwd);
  if (!hasGitWorkspace(root)) return { sharedFolder: root };
  // Validate the repository first so a broken .git fails immediately without
  // spawning sibling git processes that could still hold the folder open.
  const topLines = (await git(root, 'rev-parse', '--show-toplevel', '--git-common-dir')).split(/\r?\n/);
  const repo = realpathSync.native(topLines[0]);
  const gitCommonDir = topLines[1] ? realpathSync.native(path.resolve(root, topLines[1])) : undefined;
  const target = await resolveTarget(root);
  // A fresh directory under the project keeps approval checks scoped to this
  // project. Ignore only its contents, without editing the user's excludes.
  const dir = mkdtempSync(path.join(root, '.pi-swarm-'));
  writeFileSync(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' });
  if (typeof process?.pid === 'number' && Number.isSafeInteger(process.pid) && process.pid > 0) {
    try { writeFileSync(path.join(dir, '.owner-pid'), String(process.pid) + '\n', { flag: 'wx' }); } catch {}
  }
  const team = {
    root,
    repo,
    gitCommonDir,
    dir,
    ...target,
    identityArgs: [],
    identityChecked: false,
    subdir: path.relative(repo, root),
    trees: [],
    retained: [],
    workerMerges: new Map(),
    mergedTreeHeads: new Set(),
    integratedHead: undefined,
    pending: new Set(),
    prefix: 'swarm/' + path.basename(dir).slice(-6),
    merges: Promise.resolve()
  };
  team.orchestrator = await addTree(team, 'orchestrator', { base: 'start' });
  return team;
}

let teamPromise;
let integrating = false;
let workerNumber = 0;

function trackGit(team, operation) {
  team.pending.add(operation);
  return operation.finally(() => team.pending.delete(operation));
}

async function launchInCheckout(worker, ctx, current) {
  const pending = teamPromise ??= createTeam(ctx.cwd).catch(error => {
    if (teamPromise === pending) teamPromise = undefined;
    throw new Error('Could not prepare isolated Swarm worktrees. ' + error.message);
  });
  const team = await pending;
  if (!current()) return false;
  if (team.sharedFolder) {
    worker.team = team;
    return spawnWorker(worker, ctx, team.sharedFolder);
  }
  let created = false;
  if (!worker.tree) {
    const tree = await trackGit(team, addTree(team, 'w' + (++workerNumber) + '-' + worker.name, {
      base: worker.treeBase,
      readOnly: worker.readOnly === true,
      workerName: worker.name
    }));
    if (!current()) return false;
    worker.tree = tree;
    worker.team = team;
    created = true;
  }
  const tree = worker.tree;
  if (!created) {
    tree.readOnly = worker.readOnly === true ? true : undefined;
    const state = await inspectTree(tree, !tree.resolving);
    if (state.head !== tree.head) throw new Error('Worker branch changed outside Swarm: ' + tree.branch);
    if (current() && tree.conflictBase && !tree.resolving) {
      // Materialize conflicts only in the worker's tree on its next assignment.
      const identity = await ensureIdentityArgs(team);
      try {
        await git(tree.path, '-c', 'commit.gpgsign=false', ...identity,
          'merge', '--no-commit', '--no-ff', '--no-verify', '--no-autostash', '--no-overwrite-ignore', tree.conflictBase);
      } catch (error) {
        if (error.code !== 1 || !await git(tree.path, 'ls-files', '-u')) throw error;
      }
      tree.resolving = true;
      tree.conflict = true;
    }
  }
  return current() && spawnWorker(worker, ctx, tree.cwd);
}

async function syncTree(team, tree) {
  if (!team || team.sharedFolder || !tree || !team.orchestrator) {
    return { synced: false, head: tree?.head || '', reason: 'Git worktree synchronization is unavailable.' };
  }
  if (tree === team.orchestrator) return { synced: true, head: tree.head };
  if (tree.conflict || tree.resolving || tree.conflictBase || tree.unmerged) {
    return { synced: false, head: tree.head, reason: 'Worker worktree has unresolved conflicts or unmerged changes.' };
  }
  return trackGit(team, (async () => {
    const targetHead = team.orchestrator.head;
    const state = await inspectTree(tree, false);
    if (state.dirty) return { synced: false, head: state.head, reason: 'Worker worktree has uncommitted changes.' };
    if (state.head !== tree.head) return { synced: false, head: state.head, reason: 'Worker branch changed outside Swarm.' };
    if (state.head === targetHead) return { synced: true, head: targetHead };
    try {
      await git(tree.path, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', targetHead);
    } catch (error) {
      return { synced: false, head: tree.head, reason: 'Could not fast-forward worker worktree to orchestrator HEAD: ' + error.message };
    }
    tree.head = targetHead;
    tree.start = targetHead;
    if (team.unborn && team.subdir && !existsSync(tree.cwd)) mkdirSync(tree.cwd, { recursive: true });
    return { synced: true, head: targetHead };
  })());
}

async function retireWorkerTree(team, tree) {
  if (!team || team.sharedFolder || !tree) return { removed: false };
  if (tree === team.orchestrator) {
    return { removed: false, retainedPath: tree.path, warning: 'Cannot retire the orchestrator worktree directly.' };
  }
  const index = team.trees.indexOf(tree);
  if (index >= 0) team.trees.splice(index, 1);
  if (!Array.isArray(team.retained)) team.retained = [];
  return trackGit(team, (async () => {
    const retain = warning => {
      const entry = tree.branch + ' at ' + tree.path;
      if (!team.retained.includes(entry)) team.retained.push(entry);
      return { removed: false, retainedPath: tree.path, warning };
    };
    let head;
    try {
      const state = await inspectTree(tree, true);
      head = state.head;
    } catch (error) {
      return retain(error.message);
    }
    if (tree.unmerged || tree.conflict || tree.resolving || tree.conflictBase) {
      return retain('Retained unmerged or conflicted branch ' + tree.branch + ' at ' + tree.path + '.');
    }
    const safeByReadOnly = tree.readOnly && head === tree.start;
    if (!safeByReadOnly && head !== tree.start && head !== team.base && head !== team.orchestrator?.head) {
      try {
        await git(team.root, 'merge-base', '--is-ancestor', head, team.orchestrator.head);
      } catch {
        return retain('Retained unmerged branch ' + tree.branch + ' at ' + tree.path + '.');
      }
    }
    try {
      await git(team.root, 'worktree', 'remove', '--', tree.path);
      await git(team.root, 'update-ref', '-d', 'refs/heads/' + tree.branch, head);
      return { removed: true };
    } catch (error) {
      return retain(error.message);
    }
  })());
}

async function commitTurn(worker, turn) {
  const { tree, team } = worker;
  const active = () => {
    if (worker.pending !== turn) throw new Error('Worker stopped.');
  };
  const before = await inspectTree(tree, false);
  active();
  if (tree.readOnly) {
    if (before.dirty) {
      throw new Error('Read-only worker modified files in ' + tree.path + '. Changes were not committed or merged.');
    }
    if (before.head !== tree.head) {
      throw new Error('Read-only worker branch changed outside Swarm: ' + tree.branch);
    }
    return;
  }
  if (turn.group && before.dirty) {
    throw new Error('Grouped backlog checks must be read-only. Inspect the retained worker changes.');
  }
  if (tree.resolving && before.unmerged) {
    throw new Error('Unresolved conflicts remain. Send this worker a follow-up to resolve and stage them.');
  }
  const previousHead = tree.head;
  const wasResolving = Boolean(tree.resolving);
  let committed = false;
  let commitOut = '';
  if (before.dirty || tree.resolving) {
    await git(tree.path, 'add', '-A', '--', '.');
    if (tree.resolving) await checkConflictMarkers(tree.path, '--cached');
    active();
    // Briefings can contain private data. Keep them out of permanent history.
    commitOut = await gitCommitWrite(team, tree.path,
      'commit', '--no-verify', '-m', 'Swarm: apply changes from ' + worker.name);
    committed = true;
    tree.resolving = false;
    tree.conflictBase = undefined;
    tree.conflict = false;
  }
  const head = committed ? await readTreeHead(team, tree) : before.head;
  if (head === previousHead && !tree.unmerged) return;
  if (before.head !== previousHead) {
    await git(tree.path, 'merge-base', '--is-ancestor', previousHead, head);
  }
  if (committed) {
    const inlineStat = previousHead === tree.start && !wasResolving ? parseShortstat(commitOut) : undefined;
    tree.diffStat = inlineStat ?? parseShortstat(await git(tree.path, 'diff', '--shortstat', tree.start, head));
  }
  tree.head = head;
  tree.commit = head;
  tree.unmerged = true;
  const target = team.orchestrator;
  const merge = team.merges.then(async () => {
    const current = await inspectTree(target);
    if (current.head !== target.head) throw new Error('Orchestrator HEAD changed outside Swarm.');
    if (current.head !== tree.start) {
      try {
        await git(target.path, 'merge-tree', '--write-tree', current.head, head);
      } catch (error) {
        if (error.code !== 1) throw error;
        tree.conflictBase = current.head;
        tree.conflict = true;
        throw new Error('Merge conflict. Use swarm_message to assign resolution to ' + worker.name + '.\n' + error.message);
      }
    }
    active();
    const identity = await ensureIdentityArgs(team);
    await git(target.path, '-c', 'commit.gpgsign=false', ...identity,
      'merge', '--no-ff', '--no-edit', '--no-verify', '--no-autostash', '--no-overwrite-ignore',
      '-m', 'Merge ' + tree.branch + ' into ' + target.branch, head);
    const mergeHead = await readTreeHead(team, target);
    target.head = mergeHead;
    tree.unmerged = false;
    tree.conflict = false;
    if (!Array.isArray(tree.mergedCommits)) tree.mergedCommits = [];
    tree.mergedCommits.push(mergeHead);
    team.mergedTreeHeads?.add(head);
    const ownerName = tree.workerName || worker.name;
    if (ownerName && team.workerMerges) {
      const list = team.workerMerges.get(ownerName) ?? [];
      list.push(mergeHead);
      team.workerMerges.set(ownerName, list);
    }
  });
  team.merges = merge.catch(() => {});
  await merge;
}

async function revertWorker(team, name, signal) {
  if (!team || team.sharedFolder) {
    throw new Error('Selective worker revert requires a Git Swarm workspace.');
  }
  const workerName = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!workerName) throw new Error('Provide a valid worker name to revert.');
  const target = team.orchestrator;
  const operation = team.merges.then(async () => {
    signal?.throwIfAborted();
    const recorded = team.workerMerges?.get(workerName);
    const branchPattern = new RegExp('/w\\d+-' + workerName.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + '$');
    const matchingTrees = team.trees.filter(t => t !== target &&
      (t.workerName ? t.workerName === workerName : branchPattern.test(t.branch)));
    const commits = recorded?.length
      ? [...recorded]
      : matchingTrees.flatMap(t => Array.isArray(t.mergedCommits) ? t.mergedCommits : []);
    if (!commits.length) {
      return {
        reverted: 0,
        orchestratorHead: target.head,
        message: 'No merged commits found for worker "' + workerName + '".'
      };
    }
    const current = await inspectTree(target);
    if (current.head !== target.head) throw new Error('Orchestrator HEAD changed outside Swarm.');
    const beforeHead = current.head;
    const identity = await ensureIdentityArgs(team);
    const noHooksDir = path.join(team.dir, '.no-hooks');
    let reverted = 0;
    try {
      for (const commitHash of [...commits].reverse()) {
        signal?.throwIfAborted();
        await git(target.path, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + noHooksDir,
          ...identity, 'revert', '--no-edit', '-m', '1', commitHash);
        reverted += 1;
      }
    } catch (error) {
      await git(target.path, 'revert', '--abort').catch(() => {});
      await git(target.path, 'reset', '--hard', beforeHead).catch(() => {});
      target.head = beforeHead;
      throw new Error('Could not cleanly revert worker "' + workerName + '" on orchestrator (restored clean state at ' +
        beforeHead + '): ' + (error instanceof Error ? error.message : String(error)));
    }
    const newHead = await readTreeHead(team, target);
    target.head = newHead;
    team.workerMerges?.delete(workerName);
    for (const tree of matchingTrees) tree.mergedCommits = [];
    return {
      reverted,
      orchestratorHead: newHead,
      message: 'Reverted ' + reverted + ' merge commit(s) from worker "' + workerName + '". Orchestrator HEAD: ' + newHead
    };
  });
  team.merges = operation.catch(() => {});
  return trackGit(team, operation);
}

function teamSummary(team) {
  if (!team || team.sharedFolder) return { mode: 'folder' };
  let unmergedCount = 0;
  let conflictCount = 0;
  for (const tree of team.trees) {
    if (tree === team.orchestrator) continue;
    if (tree.unmerged) unmergedCount += 1;
    if (tree.conflict || tree.resolving || tree.conflictBase) conflictCount += 1;
  }
  return {
    mode: 'git',
    base: team.base,
    targetLabel: team.label,
    orchestratorHead: team.orchestrator?.head,
    integratedHead: team.integratedHead,
    unmergedCount,
    conflictCount
  };
}

function teamText(team) {
  if (team.sharedFolder) return sharedFolderNotice + '\nFolder: ' + team.sharedFolder;
  const target = team.orchestrator;
  return 'Orchestrator ' + target.branch + ' at ' + target.path + '\nBase ' + team.label + ': ' + team.base +
    (team.unborn ? ' (empty start, no existing commit)' : '') +
    '\nOrchestrator HEAD: ' + target.head;
}

async function reviewTeam(team, diffOffset) {
  if (team.sharedFolder) return teamText(team);
  const target = team.orchestrator;
  const { head } = await inspectTree(target);
  if (head !== target.head) throw new Error('Orchestrator HEAD changed outside Swarm. Inspect the retained checkout.');
  if (diffOffset !== undefined) {
    if (!Number.isSafeInteger(diffOffset) || diffOffset < 0) throw new Error('Invalid diff offset.');
    const patch = await git(target.path, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', team.base, head);
    const end = diffOffset + 16000;
    const next = end < patch.length ? '\nNext swarm_status diffOffset: ' + end : '';
    return teamText(team) + '\n' + patch.slice(diffOffset, end) + next;
  }
  const stat = await git(target.path, 'diff', '--stat', team.base, head);
  return teamText(team) + '\n' + (stat.slice(0, 4000) || 'No changes to publish.');
}

// Project checks still require normal tool approval. Only fixed commands or
// validated package.json script slugs can reach the shell, never an expression,
// script body or arbitrary flag from the lead.
const verificationCommands = new Set([
  'npm test', 'node --test', 'bun test', 'python -m pytest', 'python -m unittest', 'pytest',
  'uv run pytest', 'ruff check', 'mypy', 'npx tsc --noEmit', 'npx vitest run',
  'go test ./...', 'go vet ./...', 'cargo test', 'cargo check', 'cargo clippy',
  'dotnet test', 'dotnet build', 'mvn test', 'gradle test', 'make test', 'make check'
]);
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];
for (const manager of PACKAGE_MANAGERS) {
  for (const script of ['test', 'check', 'verify', 'typecheck', 'lint', 'build', 'test:unit', 'test:integration', 'test:e2e', 'test:ui']) {
    verificationCommands.add(manager + ' run ' + script);
  }
}

const VERIFICATION_SCRIPT_SLUG =
  /^(?:test|check|verify|typecheck|lint|build|tsc|vitest|jest|playwright|pytest|fmt:check|format:check)(?:[:._-][a-zA-Z0-9:._-]+)?$/;

function allowedVerificationCommands(cwd) {
  const allowed = new Set(verificationCommands);
  if (!cwd) return allowed;
  const raw = readTextIfPresent(path.join(cwd, 'package.json'));
  if (!raw) return allowed;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return allowed; }
  const scripts = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.scripts : undefined;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return allowed;
  for (const [name, body] of Object.entries(scripts)) {
    if (typeof body !== 'string' || !body.trim()) continue;
    if (name.startsWith('-') || name.length > 128 || !VERIFICATION_SCRIPT_SLUG.test(name)) continue;
    for (const manager of PACKAGE_MANAGERS) {
      allowed.add(manager + ' run ' + name);
    }
  }
  return allowed;
}

// A check must run as a plain command. Node marks every process a test file
// starts with NODE_TEST_CONTEXT, and a 'node --test' that inherits it skips
// its own files ("run() is being called recursively") — the check would pass
// without running anything, and a tree it was meant to dirty would stay clean.
// The app's own process never carries it; dropping it here also keeps a check
// honest when this extension itself is exercised from a test run.
function runCheck(command, cwd, signal) {
  return new Promise((resolve, reject) => {
    const env = stripBridgeEnv(process.env);
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const append = chunk => { tail = (tail + chunk).slice(-3000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    let stopped = false;
    let settled = false;
    const stop = () => { stopped = true; killProcessTree(child); };
    const timer = setTimeout(stop, DEFAULT_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    child.on('error', error => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on('close', code => {
      cleanup();
      if (settled) return;
      settled = true;
      if (code !== 0 || stopped || signal?.aborted) reject(new Error('Check failed: ' + command + '\n' + tail));
      else resolve(command + ' passed.\n' + tail);
    });
  });
}

async function targetCheckout(team) {
  const moved = () => new Error(team.label + ' moved. Start a new Swarm from the updated checkout.');
  let folder = team.repo;
  if (team.ref === 'HEAD') {
    const [symRef, gitDir, state] = await awaitAllGit([
      optionalRef(folder, 'symbolic-ref', '--quiet', 'HEAD'),
      resolveGitDir(folder),
      inspectTree({ path: folder, branch: team.branch }, true, team.unborn)
    ]);
    if (symRef) throw moved();
    if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
        .some(name => existsSync(path.join(gitDir, name)))) {
      throw new Error('An unfinished Git operation is in progress on ' + team.label + '.');
    }
    if (!team.unborn && state.head !== team.base) throw moved();
    return folder;
  }
  const fastCurrent = !team.unborn ? readLooseRef(team.gitCommonDir, team.ref) : undefined;
  const [current, rawWorktrees] = await awaitAllGit([
    fastCurrent !== undefined
      ? Promise.resolve(fastCurrent)
      : optionalRef(team.root, 'rev-parse', '--verify', '--quiet', team.ref + '^{commit}'),
    git(team.root, 'worktree', 'list', '--porcelain', '-z')
  ]);
  if (current !== (team.unborn ? undefined : team.base)) throw moved();
  const entries = rawWorktrees.split('\0\0');
  const checkedOut = entries.filter(row => row.split('\0').includes('branch ' + team.ref));
  if (checkedOut.length > 1) throw new Error('Multiple ' + team.label + ' checkouts. Cannot update them safely.');
  if (!checkedOut.length) {
    if (team.unborn) throw moved();
    return;
  }
  folder = checkedOut[0].split('\0')[0].slice('worktree '.length);
  const [gitDir, state] = await awaitAllGit([
    resolveGitDir(folder),
    inspectTree({ path: folder, branch: team.branch }, true, team.unborn)
  ]);
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
      .some(name => existsSync(path.join(gitDir, name)))) {
    throw new Error('An unfinished Git operation is in progress on ' + team.label + '.');
  }
  if (!team.unborn && state.head !== team.base) throw moved();
  return folder;
}

async function integrate(input, signal) {
  if (integrating || !teamPromise) return taskError('No available Swarm to integrate.');
  integrating = true;
  try {
    const team = await teamPromise;
    if (team.sharedFolder) return taskError(sharedFolderNotice);
    const target = team.orchestrator;
    const head = input.head;
    const checks = Array.isArray(input.checks) ? [...input.checks] : [];
    const allowedChecks = allowedVerificationCommands(team.unborn ? target.cwd : team.root);
    if (!checks.length || checks.some(check => !allowedChecks.has(check))) {
      return taskError('Choose predefined verification commands only: ' + [...allowedChecks].join(', '));
    }
    const assertTeamReady = () => {
      if (signal?.aborted || !workers.size || team.pending.size || team.trees.some(tree => tree.unmerged) ||
          [...workers.values()].some(w =>
          w.pending || w.queue.length || w.status !== 'idle' || w.cancelledReport)) {
        throw new Error('All workers must finish successfully before integration.');
      }
      if (head !== target.head || head === team.base) {
        throw new Error('No changes or stale orchestrator commit. Review swarm_status before integration.');
      }
    };
    const checkTeam = async initial => {
      assertTeamReady();
      if (initial) {
        const [targetState, , , checkout] = await awaitAllGit([
          inspectTree(target),
          git(target.path, 'merge-base', '--is-ancestor', team.base, head),
          checkConflictMarkers(target.path, team.base, head),
          targetCheckout(team)
        ]);
        if (head !== targetState.head) {
          throw new Error('No changes or stale orchestrator commit. Review swarm_status before integration.');
        }
        return checkout;
      }
      const [targetState, checkout] = await awaitAllGit([
        inspectTree(target),
        targetCheckout(team)
      ]);
      if (head !== targetState.head) {
        throw new Error('No changes or stale orchestrator commit. Review swarm_status before integration.');
      }
      return checkout;
    };
    await checkTeam(true);
    const reports = [];
    for (const command of checks) {
      signal?.throwIfAborted();
      reports.push(await runCheck(command, target.cwd, signal));
    }
    const checkout = await checkTeam(false);
    signal?.throwIfAborted();
    if (checkout) await git(checkout, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', head);
    else await git(team.root, 'update-ref', '-m', 'Swarm integration', team.ref, head, team.base);
    const verifiedHead = (team.ref !== 'HEAD' ? readLooseRef(team.gitCommonDir, team.ref) : undefined) ??
      await git(team.root, 'rev-parse', '--verify', team.ref);
    if (verifiedHead !== head) {
      throw new Error(team.label + ' changed during integration. Inspect the checkout before retrying.');
    }
    team.base = head;
    team.unborn = false;
    team.integratedHead = head;
    return { content: [{ type: 'text', text: 'Merged ' + target.branch + ' into local ' + team.label + ' at ' + head +
      '.\n' + reports.join('\n') }], details: { workers: snapshots(), head } };
  } catch (error) {
    return taskError(error.message);
  } finally {
    integrating = false;
  }
}

// Safely clean up abandoned clean .pi-swarm-* worktrees left behind by crashed
// or killed sessions. Active team directories, peer live-PID sessions, young
// lockless directories, dirty worktrees, locked worktrees and unmerged branches
// are skipped so no live or unmerged work is ever discarded.
async function pruneOrphanWorktrees(cwd, options = {}) {
  const removed = [];
  const skipped = [];
  const root = realpathSync.native(cwd);
  if (!hasGitWorkspace(root)) return { removed, skipped };
  const minAgeMs = typeof options?.minAgeMs === 'number' && Number.isFinite(options.minAgeMs) && options.minAgeMs >= 0
    ? options.minAgeMs
    : DEFAULT_ORPHAN_MIN_AGE_MS;
  const activeTeam = teamPromise ? await teamPromise.catch(() => undefined) : undefined;
  const activeDir = activeTeam?.dir ? normalizeFsPath(activeTeam.dir) : undefined;
  const orphanDirs = readDirSafe(root)
    .filter(entry => entry.isDirectory() && /^\.pi-swarm-[A-Za-z0-9._-]+$/.test(entry.name))
    .map(entry => path.join(root, entry.name))
    .filter(dir => normalizeFsPath(dir) !== activeDir);
  if (!orphanDirs.length) return { removed, skipped };

  const rawWorktrees = await git(root, 'worktree', 'list', '--porcelain', '-z');
  const registered = rawWorktrees.split('\0\0').filter(Boolean).map(block => {
    const lines = block.split('\0').filter(Boolean);
    let wtPath = '';
    let branch = '';
    let head = '';
    let locked = false;
    let prunable = false;
    for (const line of lines) {
      if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length);
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length);
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length);
      else if (line === 'locked' || line.startsWith('locked ')) locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true;
    }
    return { path: wtPath, branch, head, locked, prunable };
  }).filter(entry => entry.path);

  for (const orphanDir of orphanDirs) {
    const ownerPidRaw = readTextIfPresent(path.join(orphanDir, '.owner-pid'));
    if (ownerPidRaw !== undefined) {
      const ownerPid = Number(ownerPidRaw.trim());
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || isProcessAlive(ownerPid)) {
        skipped.push(orphanDir);
        continue;
      }
    } else if (minAgeMs > 0) {
      const mtimeMs = dirMtimeMs(orphanDir);
      if (mtimeMs === undefined || Date.now() - mtimeMs < minAgeMs) {
        skipped.push(orphanDir);
        continue;
      }
    }
    const members = registered.filter(entry => isInsideDir(orphanDir, entry.path));
    let dirKept = false;
    for (const member of members) {
      if (member.locked || member.prunable || !member.branch.startsWith('refs/heads/swarm/')) {
        skipped.push(member.path);
        dirKept = true;
        continue;
      }
      const shortBranch = member.branch.slice('refs/heads/'.length);
      try {
        const { head } = await inspectTree({ path: member.path, branch: shortBranch }, true);
        const containing = await git(root, 'for-each-ref', '--format=%(refname)', '--contains', head, 'refs/heads/');
        const coveredByLocal = containing.split(/\r?\n/).some(ref => ref && !ref.startsWith('refs/heads/swarm/'));
        let covered = coveredByLocal;
        if (!covered) {
          const headCommit = await optionalRef(root, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
          if (headCommit) {
            try {
              await git(root, 'merge-base', '--is-ancestor', head, headCommit);
              covered = true;
            } catch {}
          }
        }
        if (!covered) {
          skipped.push(member.path);
          dirKept = true;
          continue;
        }
        await git(root, 'worktree', 'remove', '--', member.path);
        await git(root, 'update-ref', '-d', member.branch, head);
        removed.push(member.path);
      } catch {
        skipped.push(member.path);
        dirKept = true;
      }
    }
    if (!dirKept) {
      const remaining = readDirSafe(orphanDir).filter(entry => entry.name !== '.gitignore' && entry.name !== '.owner-pid');
      if (!remaining.length) {
        try {
          if (existsSync(path.join(orphanDir, '.gitignore'))) unlinkSync(path.join(orphanDir, '.gitignore'));
          if (existsSync(path.join(orphanDir, '.owner-pid'))) unlinkSync(path.join(orphanDir, '.owner-pid'));
          rmdirSync(orphanDir);
          if (!members.length) removed.push(orphanDir);
        } catch {
          skipped.push(orphanDir);
        }
      } else {
        skipped.push(orphanDir);
      }
    }
  }
  return { removed, skipped };
}

// Retire only clean checkouts covered by the pinned destination. The private
// seed of a still-unborn branch is also safe to remove after read-only work.
// A conflict or an interrupted session leaves recoverable branches and files.
async function closeTeam() {
  const pending = teamPromise;
  teamPromise = undefined;
  if (!pending) return '';
  const team = await pending.catch(() => undefined);
  if (!team) return '';
  if (team.sharedFolder) return '\nEdits remain in the shared folder.';
  await Promise.allSettled(team.pending);
  const kept = Array.isArray(team.retained) ? [...team.retained] : [];
  const destRef = team.unborn ? team.base : team.ref;
  const destHead = team.unborn
    ? team.base
    : (team.ref !== 'HEAD' ? readLooseRef(team.gitCommonDir, team.ref) : undefined) ??
      await optionalRef(team.root, 'rev-parse', '--verify', '--quiet', team.ref + '^{commit}');
  const states = await Promise.all(team.trees.map(async tree => {
    try {
      const { head } = await inspectTree(tree);
      const knownAncestor = head === destHead ||
        (Boolean(destHead) && team.integratedHead === destHead && Boolean(team.mergedTreeHeads?.has(head)));
      if (!knownAncestor) {
        await git(team.root, 'merge-base', '--is-ancestor', head, destRef);
      }
      return { tree, head, ok: true };
    } catch {
      return { tree, head: undefined, ok: false };
    }
  }));
  for (const entry of states) {
    if (!entry.ok) {
      kept.push(entry.tree.branch + ' at ' + entry.tree.path);
      continue;
    }
    try {
      await git(team.root, 'worktree', 'remove', '--', entry.tree.path);
      await git(team.root, 'update-ref', '-d', 'refs/heads/' + entry.tree.branch, entry.head);
    } catch {
      kept.push(entry.tree.branch + ' at ' + entry.tree.path);
    }
  }
  if (!kept.length) {
    try {
      unlinkSync(path.join(team.dir, '.gitignore'));
      if (existsSync(path.join(team.dir, '.owner-pid'))) unlinkSync(path.join(team.dir, '.owner-pid'));
      rmdirSync(team.dir);
    } catch {}
  }
  return kept.length ? '\nPreserved: ' + kept.join(', ') : '';
}
`
