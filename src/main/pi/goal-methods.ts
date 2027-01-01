// Method outcomes outlive a stall, but belong only to the active goal branch.
// Keep raw operations and result bodies out of the record and its projection.
export const GOAL_METHOD_HOOKS = String.raw`
  const methodLimit = 6;
  const methodCheckHint = ' Verify the pending method against its stated criterion before switching again. Check the outcome without repeating the change. If inconclusive, use an independent test.';
  const methodChecks = new Map();

  function readGoalMethod(raw) {
    const name = noteText(raw?.name, 100);
    const check = noteText(raw?.check);
    if (name && check) return { name, check };
  }
  function readMethodRecord(raw) {
    const method = readGoalMethod(raw);
    if (method && typeof raw.key === 'string' && /^[a-f0-9]{64}$/.test(raw.key)) method.key = raw.key;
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
    const history = items => items?.length ? items.map(({ name, check, evidence }) => ({ name, check, evidence })) : undefined;
    if (!methods.pending && !methods.effective?.length && !methods.ineffective?.length) return;
    return { pending: readGoalMethod(methods.pending), effective: history(methods.effective), ineffective: history(methods.ineffective) };
  }
  function sameGoalMethod(a, b) {
    return a && b && normalizedGoalText(a.name) === normalizedGoalText(b.name) &&
      normalizedGoalText(a.check) === normalizedGoalText(b.check);
  }
  function rejectedGoalProposal(proposed) {
    const key = normalizedGoalText(proposed);
    return key && goal.work?.methods?.ineffective?.some(item => {
      const name = normalizedGoalText(item.name);
      return name && key.startsWith(name) && /^(?:$|[,，:：。]| — | because | to )/.test(key.slice(name.length));
    });
  }
  function saveGoalVerdict(method, outcome, evidence) {
    const methods = goal.work?.methods;
    const without = items => (items ?? []).filter(item => !sameGoalMethod(item, method));
    const next = {
      pending: sameGoalMethod(methods?.pending, method) ? undefined : methods?.pending,
      effective: without(methods?.effective), ineffective: without(methods?.ineffective)
    };
    next[outcome] = [{ ...method, evidence: noteText(evidence) },
      ...next[outcome]].slice(0, methodLimit);
    updateGoalWork({ methods: next });
    if (goal.work.proposed && rejectedGoalProposal(goal.work.proposed)) {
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
    const matched = goal.work?.failed?.length === 1 && goal.work.failed[0].key === key;
    if (!same) methodChecks.set(result.toolCallId ?? result, { key, failed, matched });
  }

  function rememberGoalMethod(input) {
    const method = readGoalMethod(input.method);
    const evidence = noteText(input.summary);
    if (!method || !evidence) return;
    const methods = goal.work?.methods;
    const pending = sameGoalMethod(methods?.pending, method) ? methods.pending : undefined;
    const failure = goal.work?.failed?.length === 1 ? goal.work.failed[0] : undefined;
    const observation = input.method.checkId ? methodChecks.get(input.method.checkId)
      : methodChecks.size === 1 ? methodChecks.values().next().value : undefined;
    const prior = methods?.ineffective?.find(item => sameGoalMethod(item, method));
    const recheck = input.method.recheck === true;
    const key = pending?.key ?? prior?.key ?? (recheck ? (observation?.matched ? observation.key : failure?.key) : undefined);
    const outcome = input.method.outcome;
    const relevant = observation && (key ? observation.key === key : !recheck);
    if (relevant && (outcome === 'ineffective' || (outcome === 'effective' && !observation.failed))) {
      saveGoalVerdict({ ...method, key }, outcome, evidence);
      return outcome;
    }
    if (goalRoundWorked && !pending && (!prior || goalRoundEdited)) {
      updateGoalWork({ methods: { ...methods, pending: { ...method, key } } });
    }
  }
`
