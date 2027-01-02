// Runs inside Pi. A review rides on the next normal continuation. Tool calls,
// context rebuilds and interrupted runs never advance this branch's clock.
export const GOAL_REVIEW_HOOKS = String.raw`
  const goalReviewInterval = 3;
  const goalReviewIntro = ' Goal review for this round. Compare the original goal and latest user directions with verified outcomes from the last ' +
    goalReviewInterval + ' rounds. In one sentence, state what is proven, the largest remaining gap and any drift. Do not infer completion from activity or invent a percentage.';
  const goalReviewHints = {
    method: methodCheckHint,
    reuse: reuseHint,
    verify: ' An edit still needs verification against a requested outcome.',
    repair: ' A check is still failing. Test a different cause or unblock an independent requirement.',
    rethink: ' Few new checks or a repeated result. Use an independent way to validate the most important gap.',
    replan: ' The gap targeted at the last review is still open. Check whether the plan was tried and what it changed. If it failed, test a different cause or unblock an independent requirement.',
    refocus: ' A leading requirement is still open. Check whether recent work helped it before doing more of the same.',
    assess: ' Check for missed requirements even if the checklist looks complete.'
  };
  function goalReviewPrompt(kind) {
    return goalReviewIntro + goalReviewHints[kind] +
      ' Check the prior plan against its success criterion, even if an item moved, was renamed or disappeared. Drop tangents and revise priorities. Act on the highest-impact gap and verify it this round. If reporting progress, include alignment, remaining, next and verify. Never spend a round only on a review.';
  }

  function goalReviewSample(previous, plan) {
    const open = rankedGoalSteps();
    const work = goal.work;
    const issues = work?.unresolved ?? [];
    const contains = (items, target) => {
      const key = target && normalizedGoalText(target);
      return Boolean(key && items.some(text => normalizedGoalText(text) === key));
    };
    return {
      total: goal.steps?.length ?? 0, open: open.length,
      issues: issues.length, failures: work?.failed?.length ?? 0,
      carried: contains(open.map(step => step.text), previous?.priority) || contains(issues, previous?.issue),
      planOpen: contains(issues, plan?.gap),
      priority: open[0]?.priority === 'high' ? open[0].text : '',
      issue: issues[0] ?? '', needsVerification: Boolean(work?.verifyChanges),
      stalled: goalObstacle === 'repeat'
    };
  }
  function readReviewSample(raw) {
    if (!raw) return;
    const count = (n, limit) => Number.isInteger(n) && n >= 0 && n <= limit;
    if (!count(raw.total, maxTodoSteps) || !count(raw.open, raw.total) ||
        !count(raw.issues, 4) || !count(raw.failures, 4)) return;
    return {
      total: raw.total, open: raw.open, issues: raw.issues, failures: raw.failures,
      carried: raw.carried === true, planOpen: raw.planOpen === true,
      priority: noteText(raw.priority, 100), issue: noteText(raw.issue),
      needsVerification: raw.needsVerification === true, stalled: raw.stalled === true
    };
  }
  function readReviewPlan(raw) {
    const alignment = readGoalAlignment(raw?.alignment);
    const action = noteText(raw?.action);
    const check = noteText(raw?.check);
    if (alignment && (action || check)) return { alignment, gap: noteText(raw.gap), action, check };
  }
  function readGoalCycle(raw) {
    if (!Number.isInteger(raw?.rounds) || raw.rounds < 1 || raw.rounds > goalReviewInterval ||
        !Number.isInteger(raw.evidenceRounds) || raw.evidenceRounds < 0 || raw.evidenceRounds > raw.rounds) return;
    const previous = readReviewSample(raw.previous);
    const current = raw.rounds === goalReviewInterval ? readReviewSample(raw.current) : undefined;
    if (!previous || (raw.rounds === goalReviewInterval && !current)) return;
    return { rounds: raw.rounds, evidenceRounds: raw.evidenceRounds, previous, current, plan: readReviewPlan(raw.plan) };
  }
  function readGoalAlignment(value) {
    return value === 'on_track' || value === 'off_track' || value === 'uncertain' ? value : undefined;
  }

  // The first completed round supplies a baseline. Later cycles start at
  // the previous review. Freeze both samples while the review round works.
  function advanceGoalReview() {
    const cycle = goal.work?.cycle;
    const rounds = cycle && !cycle.current ? cycle.rounds + 1 : 1;
    const evidenceRounds = (rounds === 1 ? 0 : cycle.evidenceRounds) + Number(goalRoundWorked);
    const previous = cycle?.current ?? cycle?.previous ?? goalReviewSample();
    // Keep one review's decision independent of ordinary next-step proposals.
    // Only an accepted review report can set alignment. Retire the old plan
    // after the next review even when the model gives no replacement.
    const plan = cycle?.current ? readReviewPlan({
      alignment: goal.work.alignment, gap: goal.work.unresolved?.[0],
      action: goal.work.proposed, check: goal.work.verifyWith
    }) : cycle?.plan;
    const current = rounds === goalReviewInterval ? goalReviewSample(previous, plan) : undefined;
    updateGoalWork({ cycle: { rounds, evidenceRounds, previous, current, plan },
      alignment: current ? undefined : goal.work?.alignment });
  }
  function goalReviewAction() {
    const cycle = goal?.work?.cycle;
    if (!cycle?.current) return;
    const { current, evidenceRounds } = cycle;
    if (goal.work.methods?.pending) return 'method';
    if (current.needsVerification) return 'verify';
    if (current.failures) return 'repair';
    if (cycle.plan && current.planOpen) return 'replan';
    if (current.stalled || evidenceRounds < 2) return 'rethink';
    if (current.carried) return 'refocus';
    return 'assess';
  }
  function goalReviewContext(cycle) {
    if (!cycle?.current) return;
    const counts = ({ total, open, issues, failures }) => ({ total, open, issues, failures });
    return { rounds: cycle.rounds, evidenceRounds: cycle.evidenceRounds,
      previous: counts(cycle.previous), current: counts(cycle.current), priorPlan: cycle.plan };
  }
`
