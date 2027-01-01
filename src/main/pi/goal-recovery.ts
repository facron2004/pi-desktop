// Runs in the generated extension. An observation can be new without moving
// the objective forward. Count completed continuations independently of the
// review cycle and of Pi's tool turns.
export const GOAL_RECOVERY_HOOKS = String.raw`
  const goalStallReasons = { failure: 'trace', repeat: 'contrast', idle: 'probe', gap: 'target' };
  const recoveryIntro = ' Progress has stalled. ';
  const recoveryAdvice = {
    method: 'Keep the pending method fixed. Change how you test its success criterion if the previous check was inconclusive.',
    verify: 'A fix is waiting for verification. Check the original failure against the changed input first. If it persists, isolate the failing assumption.',
    trace: 'Locate the first failing condition. Separate input, environment and implementation causes with a discriminating check.',
    contrast: 'Reuse the unchanged result. Test a competing explanation against a counterexample or a separate source.',
    probe: 'Turn the missing outcome into one observable pass or fail condition. Run the smallest useful check available.',
    target: 'New activity has left a requirement open. Stop broad exploration. Test the missing acceptance criterion directly.',
    independent: 'Keep the blocked item open and advance an independent requirement. Check what this reveals about the original obstacle.',
    isolate: 'Reduce the task to the smallest failing case. Compare it with a known good case and vary one assumption.',
    prerequisite: 'Rebuild the dependency chain from the requested outcome. Check the earliest unproven prerequisite. Pursue any independent work before reporting an external blocker.'
  };
  const recoveryPrompts = Object.fromEntries(Object.entries(recoveryAdvice).map(([key, advice]) =>
    [key, recoveryIntro + 'Briefly identify the obstacle, evidence and likely cause. ' + advice +
      ' Use a different approach and state its pass condition. Act and verify this round. When reporting progress, record any approach disproved by evidence in ruledOut. Respect permissions. Avoid repeated side effects or invented work.']));
  const recoverySuffixes = new Set(Object.values(recoveryPrompts));

  let goalRoundClosed = false;
  let goalRoundEdited = false;
  let goalRoundFailed = false;
  let goalRoundRepeated = false;
  let goalRuledOut = '';
  function resetGoalRecoveryRound() {
    methodChecks.clear();
    goalRoundClosed = goalRoundEdited = goalRoundFailed = goalRoundRepeated = false;
    goalRuledOut = '';
  }

  function readGoalStall(raw) {
    if (!Number.isSafeInteger(raw?.rounds) || raw.rounds < 1 ||
        typeof raw.reason !== 'string' || !Object.hasOwn(goalStallReasons, raw.reason)) return;
    const ruledOut = noteList(raw.ruledOut, 2);
    return { rounds: raw.rounds, reason: raw.reason, ...(ruledOut.length ? { ruledOut } : {}) };
  }
  function advanceGoalRecovery() {
    const work = goal.work;
    // A proposed fix is still an experiment while the original test fails.
    const advanced = goalRoundWorked && (goalRoundClosed || (goalRoundEdited && !work?.failed?.length));
    let reason;
    if (!advanced) {
      if (work?.failed?.length) reason = 'failure';
      else if (goalRoundRepeated || goalObstacle === 'repeat') reason = 'repeat';
      else if (!goalRoundWorked) reason = 'idle';
      else if (work?.unresolved?.length || goal.openSteps?.length || work?.verifyChanges) reason = 'gap';
    }
    if (reason || work?.stall) {
      const rounds = Math.min(Number.MAX_SAFE_INTEGER, (work?.stall?.rounds ?? 0) + 1);
      const ruledOut = (work?.stall?.ruledOut ?? []).filter(item => item !== goalRuledOut);
      if (goalRuledOut) ruledOut.push(goalRuledOut);
      updateGoalWork({ stall: reason ? readGoalStall({ rounds, reason, ruledOut: ruledOut.slice(-2) }) : undefined });
    }
  }
  function goalRecovery(open = rankedGoalSteps()) {
    const stall = goal?.work?.stall;
    if (!stall || stall.rounds < (stall.reason === 'gap' ? 3 : 2)) return;
    let strategy = goalStallReasons[stall.reason];
    if (goal.work.methods?.pending) strategy = 'method';
    else if (goal.work.verifyChanges && stall.reason === 'failure') strategy = 'verify';
    else if (stall.rounds >= 6) strategy = 'prerequisite';
    else if (stall.rounds >= 4) strategy = open.length > 1 ? 'independent' : 'isolate';
    return { ...stall, strategy };
  }
  function goalRecoveryPrompt(recovery = goalRecovery()) {
    return recovery ? recoveryPrompts[recovery.strategy] : '';
  }
`
