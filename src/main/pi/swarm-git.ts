/** Git lifecycle in the generated Pi extension. Each lead owns one integration
 * checkout. Only merges queue behind each other, never worker turns or commits. */
export const swarmGitSource = String.raw`
function git(cwd, ...args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 120000, maxBuffer: 4194304 },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(new Error((stderr.trim() || stdout.trim() || error.message).slice(-4000)), { code: error.code }));
        else resolve(stdout.trimEnd());
      }).stdin?.end();
  });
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
  if (dirty && requireClean) throw new Error('Uncommitted changes in ' + tree.path + '. Nothing was discarded.');
  return { head, dirty };
}

async function addTree(team, name) {
  const branch = team.prefix + '/' + name;
  const folder = path.join(team.dir, name);
  await git(team.root, 'worktree', 'add', '--no-track', '-b', branch, '--', folder, team.base);
  const cwd = path.join(folder, team.subdir);
  const tree = { path: folder, branch, cwd, head: team.base, start: team.base };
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
  base = await git(root, '-c', 'user.name=Swarm', '-c', 'user.email=swarm@localhost',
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
  const repo = realpathSync.native(await git(root, 'rev-parse', '--show-toplevel'));
  const target = await resolveTarget(root);
  // A fresh directory under the project keeps approval checks scoped to this
  // project. Ignore only its contents, without editing the user's excludes.
  const dir = mkdtempSync(path.join(root, '.pi-swarm-'));
  writeFileSync(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' });
  const team = { root, repo, dir, ...target, subdir: path.relative(repo, root), trees: [], pending: new Set(),
    prefix: 'swarm/' + path.basename(dir).slice(-6), merges: Promise.resolve() };
  team.orchestrator = await addTree(team, 'orchestrator');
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
  if (!worker.tree) {
    const tree = await trackGit(team, addTree(team, 'w' + (++workerNumber) + '-' + worker.name));
    if (!current()) return false;
    worker.tree = tree;
    worker.team = team;
  }
  const tree = worker.tree;
  const state = await inspectTree(tree, !tree.resolving);
  if (state.head !== tree.head) throw new Error('Worker branch changed outside Swarm: ' + tree.branch);
  if (current() && tree.conflictBase && !tree.resolving) {
    // Materialize conflicts only in the worker's tree on its next assignment.
    try {
      await git(tree.path, 'merge', '--no-commit', '--no-ff', '--no-autostash', '--no-overwrite-ignore', tree.conflictBase);
    } catch (error) {
      if (error.code !== 1 || !await git(tree.path, 'ls-files', '-u')) throw error;
    }
    tree.resolving = true;
  }
  return current() && spawnWorker(worker, ctx, tree.cwd);
}

async function commitTurn(worker, turn) {
  const { tree, team } = worker;
  const active = () => {
    if (worker.pending !== turn) throw new Error('Worker stopped.');
  };
  const before = await inspectTree(tree, false);
  active();
  if (turn.group && before.dirty) {
    throw new Error('Grouped backlog checks must be read-only. Inspect the retained worker changes.');
  }
  if (tree.resolving && await git(tree.path, 'ls-files', '-u')) {
    throw new Error('Unresolved conflicts remain. Send this worker a follow-up to resolve and stage them.');
  }
  if (before.dirty || tree.resolving) {
    await git(tree.path, 'add', '-A', '--', '.');
    if (tree.resolving) await git(tree.path, 'diff', '--cached', '--check');
    active();
    // Briefings can contain private data. Keep them out of permanent history.
    await git(tree.path, 'commit', '-m', 'Swarm: apply changes from ' + worker.name);
    tree.resolving = false;
    tree.conflictBase = undefined;
  }
  const head = before.dirty || tree.unmerged ? (await inspectTree(tree)).head : before.head;
  if (head === tree.head && !tree.unmerged) return;
  await git(tree.path, 'merge-base', '--is-ancestor', tree.head, head);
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
        throw new Error('Merge conflict. Use swarm_message to assign resolution to ' + worker.name + '.\n' + error.message);
      }
    }
    active();
    await git(target.path, 'merge', '--no-ff', '--no-edit', '--no-autostash', '--no-overwrite-ignore',
      '-m', 'Merge ' + tree.branch + ' into ' + target.branch, head);
    target.head = (await inspectTree(target)).head;
    tree.unmerged = false;
  });
  team.merges = merge.catch(() => {});
  await merge;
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

// Project checks still require normal tool approval. Only fixed commands can
// reach the shell, never an expression, script body or flag from the lead.
const verificationCommands = new Set([
  'npm test', 'node --test', 'bun test', 'python -m pytest', 'python -m unittest', 'pytest',
  'go test ./...', 'go vet ./...', 'cargo test', 'cargo check', 'cargo clippy',
  'dotnet test', 'dotnet build', 'mvn test', 'gradle test', 'make test', 'make check'
]);
for (const manager of ['npm', 'pnpm', 'yarn', 'bun']) {
  for (const script of ['test', 'check', 'verify', 'typecheck', 'lint', 'build', 'test:unit', 'test:integration', 'test:e2e', 'test:ui']) {
    verificationCommands.add(manager + ' run ' + script);
  }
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
  const current = await optionalRef(team.root, 'rev-parse', '--verify', '--quiet', team.ref + '^{commit}');
  if (current !== (team.unborn ? undefined : team.base)) throw moved();
  let folder = team.repo;
  if (team.ref === 'HEAD') {
    if (await optionalRef(folder, 'symbolic-ref', '--quiet', 'HEAD')) throw moved();
  } else {
    const entries = (await git(team.root, 'worktree', 'list', '--porcelain', '-z')).split('\0\0');
    const checkedOut = entries.filter(row => row.split('\0').includes('branch ' + team.ref));
    if (checkedOut.length > 1) throw new Error('Multiple ' + team.label + ' checkouts. Cannot update them safely.');
    if (!checkedOut.length) {
      if (team.unborn) throw moved();
      return;
    }
    folder = checkedOut[0].split('\0')[0].slice('worktree '.length);
  }
  const gitDir = await git(folder, 'rev-parse', '--absolute-git-dir');
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
      .some(name => existsSync(path.join(gitDir, name)))) {
    throw new Error('An unfinished Git operation is in progress on ' + team.label + '.');
  }
  const state = await inspectTree({ path: folder, branch: team.branch }, true, team.unborn);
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
    if (!checks.length || checks.some(check => !verificationCommands.has(check))) {
      return taskError('Choose predefined verification commands only: ' + [...verificationCommands].join(', '));
    }
    const checkTeam = async () => {
      if (signal?.aborted || !workers.size || team.pending.size || team.trees.some(tree => tree.unmerged) ||
          [...workers.values()].some(w =>
          w.pending || w.queue.length || w.status !== 'idle' || w.cancelledReport)) {
        throw new Error('All workers must finish successfully before integration.');
      }
      if (head !== target.head || head === team.base || head !== (await inspectTree(target)).head) {
        throw new Error('No changes or stale orchestrator commit. Review swarm_status before integration.');
      }
      await git(target.path, 'merge-base', '--is-ancestor', team.base, head);
      await git(target.path, 'diff', '--check', team.base, head);
      return targetCheckout(team);
    };
    await checkTeam();
    const reports = [];
    for (const command of checks) {
      signal?.throwIfAborted();
      reports.push(await runCheck(command, target.path, signal));
    }
    const checkout = await checkTeam();
    signal?.throwIfAborted();
    if (checkout) await git(checkout, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', head);
    else await git(team.root, 'update-ref', '-m', 'Swarm integration', team.ref, head, team.base);
    if (await git(team.root, 'rev-parse', '--verify', team.ref) !== head) {
      throw new Error(team.label + ' changed during integration. Inspect the checkout before retrying.');
    }
    team.base = head;
    team.unborn = false;
    return { content: [{ type: 'text', text: 'Merged ' + target.branch + ' into local ' + team.label + ' at ' + head +
      '.\n' + reports.join('\n') }], details: { workers: snapshots(), head } };
  } catch (error) {
    return taskError(error.message);
  } finally {
    integrating = false;
  }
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
  const kept = [];
  for (const tree of team.trees) {
    try {
      const { head } = await inspectTree(tree);
      await git(team.root, 'merge-base', '--is-ancestor', head, team.unborn ? team.base : team.ref);
      await git(team.root, 'worktree', 'remove', '--', tree.path);
      await git(team.root, 'update-ref', '-d', 'refs/heads/' + tree.branch, head);
    } catch {
      kept.push(tree.branch + ' at ' + tree.path);
    }
  }
  if (!kept.length) {
    try {
      unlinkSync(path.join(team.dir, '.gitignore'));
      rmdirSync(team.dir);
    } catch {}
  }
  return kept.length ? '\nPreserved: ' + kept.join(', ') : '';
}
`
