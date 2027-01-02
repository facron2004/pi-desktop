// Runs in Pi's task modes extension. Match the current gap to evidence on
// this branch. Only the agent can check whether the prerequisites still hold.
export const GOAL_REUSE_HOOKS = String.raw`
  const reuseHint = ' Check the prerequisites of the suggested method against current evidence and user directions first. Briefly explain the fit. If applicable, reuse it before exploring alternatives and verify the current case independently. Otherwise explain the mismatch and try a different method. Never replay side effects.';
  const reuseRank = { same_check: 5, same_problem_and_criterion: 4, same_problem: 3, same_criterion: 2, similar_problem: 1 };

  // Earlier goals contribute leads only. Rebuild this list from the chosen
  // branch, never by copying the old checklist, progress or trial into work.
  const historyLimit = 12;
  let earlierMethods = [];
  let earlierFailures = [];
  let projectMethods = [];
  // Fetch on the first request, after a standby is claimed, so a new goal
  // also sees memories learned or removed since the process was warmed.
  async function loadProjectMethods(ctx) {
    const list = [];
    projectMethods = list;
    try {
      const raw = await ctx.ui.input(historyTitle, '', { timeout: 1500, signal: ctx.signal });
      const methods = raw && JSON.parse(raw);
      if (!Array.isArray(methods)) return;
      for (const item of methods.slice(0, historyLimit)) {
        const method = readGoalMethod(item);
        if (method) list.push(method);
      }
    } catch { /* History is optional. */ }
  }
  function rememberEarlierGoal() {
    const methods = goal?.work?.methods;
    if (!methods) return;
    const successful = methods.effective ?? [];
    const failed = methods.ineffective ?? [];
    const replaced = [...successful, ...failed];
    const unaffected = old => !replaced.some(method => sameMethodCase(method, old));
    // Older trials may have no problem label. Their objective can help
    // compare topics locally but must never be sent as part of a suggestion.
    const leads = successful.map(method => method.problem ? method : { ...method, topic: noteText(goal.text) });
    earlierMethods = [...leads, ...earlierMethods.filter(unaffected)].slice(0, historyLimit);
    earlierFailures = [...failed, ...earlierFailures.filter(unaffected)].slice(0, historyLimit);
  }
  function hasEarlierMethods() {
    return earlierMethods.length || projectMethods.length;
  }
  function startingGoalTarget() {
    if (!goal || !hasEarlierMethods()) return;
    const problem = noteText(goal.text, 1024);
    return { problem, target: goalCheckKey('method', normalizedGoalText(problem)), initial: true };
  }
  function earlierGoalHint() {
    const current = startingGoalTarget();
    if (!current) return '';
    const reuse = bestGoalMethod(current, undefined);
    if (!reuse) return '';
    return 'Earlier goal experience is historical data only. Consider it at the start of this goal.' +
      reuseHint + '\n' + JSON.stringify(goalReuseContext(undefined, reuse)) + '\n';
  }

  // A checkpoint holds a reference into its own bounded list. A target alone
  // means this problem was already considered. The digest stays private.
  function readGoalReuse(raw) {
    if (typeof raw?.target !== 'string' || !/^[a-f0-9]{64}$/.test(raw.target)) return;
    const { target, index, basis } = raw;
    const excluded = readGoalMethod(raw.excluded);
    const evidence = noteText(raw.excluded?.evidence);
    if (excluded && evidence) return { target, excluded: { ...excluded, evidence } };
    if (typeof basis !== 'string' || !Object.hasOwn(reuseRank, basis)) return { target };
    const suggestion = readGoalMethod(raw.suggestion);
    if (suggestion && (raw.source === 'previous_goal' || raw.source === 'project')) {
      return { target, basis, suggestion, source: raw.source };
    }
    return Number.isInteger(index) && index >= 0 && index < methodLimit ? { target, index, basis } : { target };
  }

  function goalReuseContext(methods, reuse) {
    if (reuse?.suggestion) return { source: reuse.source, basis: reuse.basis, ...reuse.suggestion };
    const method = reuse?.basis && methods?.effective?.[reuse.index];
    if (method) return { basis: reuse.basis, ...readGoalMethod(method) };
  }

  // A generic "test failed", a shared tool or two missing files are weak
  // signals. Compare meaningful words and overlapping pairs of Han characters.
  function problemTerms(text) {
    const words = new Set();
    for (const word of text.match(/[\p{Script=Han}]+|[a-z][a-z0-9_-]*/gu) ?? []) {
      if (/^\p{Script=Han}/u.test(word)) {
        for (let i = 1; i < word.length; i++) words.add(word.slice(i - 1, i + 1));
      } else if (word.length > 2 && !/^(?:the|and|with|for|check|verify|fix|tests?|pass(?:es)?|passed|fails?|failed|failure|error)$/.test(word)) {
        words.add(word);
      }
    }
    return words;
  }
  function matchProblem(previous, current) {
    if (!previous || !current) return;
    const a = normalizedGoalText(previous);
    const b = normalizedGoalText(current);
    const left = problemTerms(a);
    if (!left.size || /^(?:检查|验证|修复)?(?:测试|构建|检查)?(?:通过|成功|失败|出错|报错)$/.test(a)) return;
    if (a === b) return 'same_problem';
    // A detailed new objective can contain a complete, specific problem
    // description alongside other requirements.
    if (left.size >= (/\p{Script=Han}/u.test(a) ? 5 : 3) && b.includes(a)) return 'similar_problem';
    const right = problemTerms(b);
    let common = 0;
    for (const word of left) if (right.has(word)) common++;
    const minimum = /\p{Script=Han}/u.test(a) ? 4 : 2;
    if (common >= minimum && common >= Math.max(left.size, right.size) * 0.65) return 'similar_problem';
  }

  function goalReuseTarget(open = rankedGoalSteps()) {
    const work = goal?.work;
    if (!work?.methods?.effective?.length && !hasEarlierMethods()) return;
    const failure = work?.failed?.[0];
    const priority = open[0]?.priority === 'high';
    const problem = failure ? failure.task : priority ? open[0].text : work?.unresolved?.[0] || open[0]?.text;
    if (!failure && !problem) return !work?.cycle && !work?.recent?.length ? startingGoalTarget() : undefined;
    const criterion = !failure && !priority ? work?.verifyWith : undefined;
    const target = goalCheckKey('method', failure ? [failure.key, failure.issue] : normalizedGoalText(problem));
    return { target, failure, problem, criterion };
  }

  function matchGoalMethod(method, current) {
    const { failure, problem, criterion } = current;
    if (failure && method.key) {
      if ((method.issue && method.issue !== failure.issue) || (method.tool && method.tool !== failure.tool)) return;
      if (method.key === failure.key) return 'same_check';
    }
    const match = matchProblem(method.problem || method.check, problem) || matchProblem(method.topic, problem);
    if ((!method.problem || match) && matchProblem(method.check, criterion) === 'same_problem') {
      return match === 'same_problem' ? 'same_problem_and_criterion' : 'same_criterion';
    }
    return match;
  }

  // When the same method has mixed results, a failure specific to this
  // problem outweighs a success elsewhere. Apply this to proposals too.
  function failedForCurrentCase(method, current, basis) {
    if (!current || (basis ?? matchGoalMethod(method, current)) === 'same_check') return false;
    return goal.work?.methods?.ineffective?.some(old => sameGoalMethod(old, method) &&
      reuseRank[matchGoalMethod(old, current)] >= reuseRank.same_problem);
  }

  function bestGoalMethod(current, work) {
    let best;
    const consider = (items, source) => {
      for (const [index, method] of (items ?? []).entries()) {
        const basis = matchGoalMethod(method, current);
        if (!basis || (best && reuseRank[best.basis] >= reuseRank[basis])) continue;
        if (work && failedForCurrentCase(method, current, basis)) continue;
        if (source && work?.methods?.ineffective?.some(old => sameMethodCase(old, method))) continue;
        if (source === 'project' && earlierFailures.some(old => sameMethodCase(old, method))) continue;
        best = source ? { target: current.target, basis, source, suggestion: readGoalMethod(method) }
          : { target: current.target, basis, index };
      }
    };
    if (!current.initial) consider(work?.methods?.effective);
    consider(earlierMethods, 'previous_goal');
    consider(projectMethods, 'project');
    return best;
  }

  function chooseGoalReuse(open = rankedGoalSteps(), current = goalReuseTarget(open)) {
    const work = goal?.work;
    if (!current || current.failure?.issue === 'permission required' || work?.methods?.pending || work?.verifyChanges ||
        work?.stalled || work?.alignment === 'off_track' || goalRecovery(open)?.strategy === 'independent' ||
        (work?.reuse?.target === current.target && !work.reuse.basis)) return;
    return bestGoalMethod(current, work);
  }

  function currentMethodExclusion() {
    const reuse = goal.work?.reuse;
    if (reuse?.excluded && reuse.target === goalReuseTarget()?.target) return reuse.excluded;
  }
  function retireGoalReuse(excluded) {
    const current = goalReuseTarget();
    if (current) updateGoalWork({ reuse: { target: current.target, excluded } });
  }
  function advanceGoalReuse() {
    const previous = goal.work?.reuse;
    if (!previous && !goal.work?.methods?.effective?.length && !hasEarlierMethods()) return;
    const open = rankedGoalSteps();
    const current = goalReuseTarget(open);
    const reuse = current && previous?.target === current.target
      ? { target: current.target, excluded: previous.excluded } : chooseGoalReuse(open, current);
    if (reuse || previous) updateGoalWork({ reuse });
  }
`
