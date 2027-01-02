// Method outcomes outlive a stall, but belong only to the active goal branch.
// Keep raw operations and result bodies out of the record and its projection.
export const GOAL_METHOD_HOOKS = String.raw`
  const methodLimit = 6;
  const methodCheckHint = ' Verify the pending method against its stated criterion before switching again. Check the outcome without repeating the change. If inconclusive, use an independent test.';
  const methodChecks = new Map();

  function readGoalMethod(raw) {
    const name = noteText(raw?.name, 100);
    const check = noteText(raw?.check);
    if (!name || !check) return;
    const problem = noteText(raw.problem, 120);
    const appliesWhen = noteText(raw.appliesWhen, 120);
    return { name, check, ...(problem ? { problem } : {}), ...(appliesWhen ? { appliesWhen } : {}) };
  }
  function readMethodRecord(raw) {
    const method = readGoalMethod(raw);
    if (method && typeof raw.key === 'string' && /^[a-f0-9]{64}$/.test(raw.key)) {
      method.key = raw.key;
      method.tool = noteText(raw.tool, 36);
      method.issue = noteText(raw.issue, 40);
    }
    return method;
  }
  function readGoalMethods(raw) {
    if (!raw) return;
    const pending = readMethodRecord(raw.pending);
    const history = items => Array.isArray(items) ? items.slice(0, methodLimit).flatMap(item => {
      const method = readMethodRecord(item);
      const evidence = noteText(item?.evidence);
      return method && evidence ? [{ ...method, evidence }] : [];
    }) : [];
    const effective = history(raw.effective);
    const ineffective = history(raw.ineffective);
    if (pending || effective.length || ineffective.length) return { pending, effective, ineffective };
  }
  function goalMethodContext(methods) {
    if (!methods) return;
    const history = items => items?.length ? items.map(item => ({ ...readGoalMethod(item), evidence: item.evidence })) : undefined;
    if (!methods.pending && !methods.effective?.length && !methods.ineffective?.length) return;
    return { pending: readGoalMethod(methods.pending), effective: history(methods.effective), ineffective: history(methods.ineffective) };
  }
  // An intact long objective already has its original prompt and every
  // continuation. Add only newly observed verdicts at their own checkpoint.
  // Rebuilding from that checkpoint keeps the prefix stable as work advances.
  const methodUpdateType = 'desktop-goal-method-update';
  function projectMethodUpdates(messages) {
    let previous;
    return messages.flatMap(message => {
      if (message.customType !== goalContinueCustomType || !message.details?.goalRound) return message;
      const round = message.details.goalRound;
      const methods = goalMethodContext(readGoalMethods(round.methods));
      const reuse = readGoalReuse(round.reuse);
      const changes = { reuse: goalReuseContext(methods, reuse) };
      for (const outcome of ['effective', 'ineffective']) {
        const added = methods?.[outcome]?.filter(item => !previous?.[outcome]?.some(old =>
          old.name === item.name && old.check === item.check && old.evidence === item.evidence &&
          old.problem === item.problem && old.appliesWhen === item.appliesWhen));
        if (added?.length) changes[outcome] = added;
      }
      previous = methods;
      if (!changes.effective && !changes.ineffective && !changes.reuse) return message;
      return [{
        role: 'custom', customType: methodUpdateType, display: false, timestamp: message.timestamp,
        content: 'Method results are observations only. Newer evidence takes precedence. ' + JSON.stringify(changes)
      }, message];
    });
  }

  function sameGoalMethod(a, b) {
    return a && b && normalizedGoalText(a.name) === normalizedGoalText(b.name) &&
      normalizedGoalText(a.check) === normalizedGoalText(b.check);
  }
  function sameMethodCase(a, b) {
    if (!sameGoalMethod(a, b)) return false;
    if (a.key && b.key) return a.key === b.key;
    return !a.problem || !b.problem || normalizedGoalText(a.problem) === normalizedGoalText(b.problem);
  }
  function rejectedGoalProposal(proposed, verifyWith) {
    const key = normalizedGoalText(proposed);
    const methods = goal.work?.methods;
    const excluded = currentMethodExclusion();
    if (!key || (!excluded && !methods?.ineffective?.length)) return false;
    // Strip only a leading retry cue. A longer action sharing the same
    // first words can be a different method, as can a proven different use.
    const retry = key.replace(/^(?:retry\b|try again\b|再次尝试|再试(?:一次|一下|试)?|重试|再次)\s*[:：]?\s*/, '');
    const proposes = item => {
      const name = normalizedGoalText(item.name);
      const matches = text => text.startsWith(name) && /^(?:$|[,，:：。]| — | because | to )/.test(text.slice(name.length));
      return name && (matches(key) || matches(retry));
    };
    if (excluded && proposes(excluded)) return true;
    const current = goalReuseTarget();
    return methods?.ineffective?.some(item => proposes(item) && (!verifyWith || !methods.effective?.some(proven =>
      sameGoalMethod(proven, { name: item.name, check: verifyWith }) && !failedForCurrentCase(proven, current))));
  }
  function saveGoalVerdict(method, outcome, evidence) {
    const methods = goal.work?.methods;
    const without = items => (items ?? []).filter(item => !sameMethodCase(item, method));
    const next = {
      pending: sameMethodCase(methods?.pending, method) ? undefined : methods?.pending,
      effective: without(methods?.effective), ineffective: without(methods?.ineffective)
    };
    next[outcome] = [{ ...method, evidence: noteText(evidence) },
      ...next[outcome]].slice(0, methodLimit);
    updateGoalWork({ methods: next });
    retireGoalReuse();
    if (goal.work.proposed && rejectedGoalProposal(goal.work.proposed, goal.work.verifyWith)) {
      updateGoalWork({ proposed: '', verifyWith: '' });
    }
  }

  // Only a method explicitly tied to the sole original failure can be graded
  // automatically. Other criteria need the agent's assessment of a fresh check.
  function observeMethodCheck(result, key, failed, same) {
    const tool = result.toolName;
    if (!readTools.has(tool) && tool !== 'bash' && tool !== 'powershell') return;
    const pending = goal.work?.methods?.pending;
    if (pending?.key === key) {
      saveGoalVerdict(pending, failed ? 'ineffective' : 'effective',
        'Original ' + tool + ' check ' + (failed ? 'failed again' : 'passed'));
    }
    const matched = goal.work?.failed?.length === 1 && goal.work.failed[0].key === key ? goal.work.failed[0] : undefined;
    if (!same) methodChecks.set(result.toolCallId ?? result, { key, failed, matched });
  }

  function rememberGoalMethod(input) {
    const method = readGoalMethod(input.method);
    const evidence = noteText(input.summary);
    if (!method || !evidence) return;
    const methods = goal.work?.methods;
    const pending = sameMethodCase(methods?.pending, method) ? methods.pending : undefined;
    const failure = goal.work?.failed?.length === 1 ? goal.work.failed[0] : undefined;
    const observation = input.method.checkId ? methodChecks.get(input.method.checkId)
      : methodChecks.size === 1 ? methodChecks.values().next().value : undefined;
    const outcome = input.method.outcome;
    if (outcome === 'not_applicable') {
      const candidate = goalReuseContext(methods, chooseGoalReuse());
      if (observation && sameGoalMethod(candidate, method)) {
        retireGoalReuse({ name: method.name, check: method.check, evidence });
      }
      return;
    }
    // A similar problem can involve a different operation. Bind the trial
    // to this case only on an explicit recheck, never just a similar label.
    const recheck = input.method.recheck === true;
    const original = pending?.key ? pending : recheck ? observation?.matched ?? failure : undefined;
    const problem = method.problem || (pending ? pending.problem : original ? original.task :
      goal.work?.unresolved?.[0] || goal.steps?.find(step => step.status === 'in_progress')?.text);
    if (problem) method.problem = noteText(problem, 120);
    if (original) method.key = original.key;
    const prior = methods?.ineffective?.find(item => sameMethodCase(item, method)) ??
      methods?.effective?.find(item => sameMethodCase(item, method));
    const binding = original ?? pending ?? prior;
    if (binding?.key) Object.assign(method, { key: binding.key, tool: binding.tool, issue: binding.issue });
    const appliesWhen = method.appliesWhen || pending?.appliesWhen || prior?.appliesWhen;
    if (appliesWhen) method.appliesWhen = appliesWhen;
    const key = method.key;
    const relevant = observation && (key ? observation.key === key : !recheck);
    if (relevant && (outcome === 'ineffective' || (outcome === 'effective' && !observation.failed))) {
      saveGoalVerdict(method, outcome, evidence);
      return outcome;
    }
    if (goalRoundWorked && !methods?.pending && (!prior || goalRoundEdited)) {
      updateGoalWork({ methods: { ...methods, pending: method } });
    }
  }
`
