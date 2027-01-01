// Runs in Pi's task modes extension. Keep observations for this goal only.
// Nothing from tool arguments or output is copied to the hidden reminders.
export const GOAL_PROGRESS_HOOKS = String.raw`
  const goalChecks = new Map();
  const goalCalls = new Map();
  const goalBatchKeys = new Set();
  const goalReports = new Set();
  let goalRoundWorked = false;
  let goalObstacle;
  let goalReported = false;
  let goalRevision = 0;
  let goalEvidence = 0;
  let goalLastAction = 0;

  function clearGoalBatch() {
    goalCalls.clear();
    goalBatchKeys.clear();
  }

  function resetGoalEvidence() {
    goalChecks.clear();
    clearGoalBatch();
    goalReports.clear();
    goalReported = false;
    goalRoundWorked = false;
    goalObstacle = undefined;
    goalRevision = 0;
    goalEvidence = 0;
    goalLastAction = 0;
    resetGoalRecoveryRound();
  }

  // Ignore key order, call ids, diagnostics and timeouts. Changing a path,
  // range, query or actual command still asks a different question.
  function goalCheckKey(name, input) {
    const args = (name === 'bash' || name === 'powershell') && typeof input?.command === 'string'
      ? { ...input, command: input.command.trim(), timeout: undefined } : input;
    const text = JSON.stringify(args ?? {}, (_name, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
    return createHash('sha256').update(name).update('\0').update(text).digest('hex');
  }

  function goalResultKey(result, failed) {
    const shell = result.toolName === 'bash' || result.toolName === 'powershell';
    const hash = createHash('sha256').update(failed ? 'error' : 'ok');
    const parts = Array.isArray(result.content) ? result.content : [{ text: result.content }];
    for (const part of parts) {
      let text = part?.text ?? part?.data;
      if (typeof text !== 'string') continue;
      // Re-running the same tests naturally changes elapsed times.
      if (shell) text = text.replace(/^(?:ℹ\s*|#\s*)?duration_ms\s+[\d.]+\s*$/gim, '')
        .replace(/^(\s*[✔✖✓]|(?:ok|not ok) \d+ -)(.*) \([\d.]+\s*m?s\)$/gm, '$1$2');
      hash.update((part?.type || 'text') + ':' + text.length + ':').update(text);
    }
    return hash.digest('hex');
  }

  function normalizedGoalText(text) {
    return text.toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!?。！？]+$/, '');
  }

  function repeatedGoalReport(text) {
    const normalized = normalizedGoalText(text);
    if (!normalized) return false;
    const key = createHash('sha256').update(normalized).digest('hex');
    if (goalReports.has(key)) return true;
    if (goalReports.size >= 16) goalReports.delete(goalReports.values().next().value);
    goalReports.add(key);
    return false;
  }

  // A tool-only loop can make many requests without reaching before_settle.
  // Allow an observation and a recheck. If both agreed, break a rapid repeat
  // before it executes. Fresh evidence, new input or elapsed time unlock it.
  function guardGoalCheck(event) {
    if (!hasActiveGoal() || event.parentToolCallId || imageRunActive) return;
    const name = event.toolName;
    if (name === questionTool || name === finishTool) return;
    const key = goalCheckKey(name, event.input);
    const previous = goalChecks.get(key);
    const change = name === 'write' || name === 'edit' || name === scheduleTool;
    const check = readTools.has(name) || name === 'bash' || name === 'powershell' || name === todoTool || name === skillTool;
    if (change || check) {
      let reason;
      if (goalBatchKeys.has(key)) {
        reason = 'This request is already in the same batch. Use its result before deciding what to do next.';
      } else if (name === scheduleTool && previous?.succeeded) {
        reason = 'This exact task is already scheduled. Do not create another copy.';
      } else if (previous && (previous.evidence === goalEvidence ||
          (previous.retryAt > Date.now() && previous.evidence >= goalLastAction && goalRecovery()))) {
        if (change && previous.succeeded) {
          reason = 'This exact change already succeeded. Verify the current state before attempting a different change.';
        } else if (previous.retryAt > Date.now()) {
          reason = 'This exact check already returned the same result twice. Reuse the evidence. Choose a different unresolved requirement or test a different hypothesis. Retry only when something can have changed.';
        }
      }
      if (reason) {
        goalCalls.set(event.toolCallId, null);
        return { block: true, terminate: true, reason };
      }
    }
    goalBatchKeys.add(key);
    goalCalls.set(event.toolCallId, key);
  }

  // A refusal is not an executed check. Match the extension's own reply
  // exactly, since ordinary test logs can quote it.
  function goalPermissionRefused(result) {
    return result.isError && Array.isArray(result.content) && result.content.some(part =>
      part?.type === 'text' && (part.text === 'The user did not approve this tool operation' ||
        part.text === 'Tool approval is unavailable' || part.text === 'The approved tool input could not be protected'));
  }

  function observeGoalTurn(message, results) {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    if (!results.length && !['aborted', 'error', 'length'].includes(message?.stopReason)) {
      const text = noteText(blocks.filter(b => b?.type === 'text').map(b => b.text).join(' '));
      const repeated = repeatedGoalReport(text);
      if (repeated && !goalRoundWorked) goalObstacle = 'repeat';
      else if (text && !repeated && !goalObstacle) {
        goalReported = false;
        if (goalRoundWorked) rememberGoalResult(text);
        else updateGoalWork({ lastReply: text });
      }
    }
    // A write and a check in one parallel batch have no guaranteed order.
    // Only a later observation can verify the effect of that change.
    const changing = results.some(result => result.toolName === 'edit' || result.toolName === 'write');
    if (results.some(result => result.toolName !== todoTool && result.toolName !== finishTool)) methodChecks.clear();
    const beforeBatch = goalEvidence;
    for (const result of results) {
      const name = result.toolName;
      if (!name || name === questionTool || name === finishTool || goalPermissionRefused(result)) continue;
      const id = result.toolCallId;
      const known = goalCalls.get(id);
      if (known === null) {
        if (name !== todoTool) goalRoundRepeated = true;
        goalObstacle = 'repeat';
        continue;
      }
      const key = known ?? goalCheckKey(name, blocks.find(b => b?.type === 'toolCall' && b.id === id)?.arguments);
      const previous = goalChecks.get(key);
      const undo = result.details?.desktopUndo;
      const hasSnapshot = (name === 'edit' || name === 'write') && typeof undo?.after === 'string';
      const failed = result.isError || Boolean(result.details?.desktopShell?.exitCode);
      const digest = goalResultKey(result, failed);
      const same = hasSnapshot ? undo.before === undo.after : previous?.digest === digest && previous.revision === goalRevision;
      if (name !== todoTool) {
        if (failed) goalRoundFailed = true;
        if (same) goalRoundRepeated = true;
      }
      if (!changing) observeMethodCheck(result, key, failed, same);
      rememberGoalCheck(result, key, failed, same);
      if (same) goalObstacle = 'repeat';
      else if (failed) goalObstacle = 'failed';
      else if (name !== todoTool) {
        goalRoundWorked = true;
        goalObstacle = undefined;
        goalEvidence++;
        // During recovery a different read alone cannot make an exhausted
        // check useful again. A possible workspace change can.
        if (!readTools.has(name) && name !== skillTool) goalLastAction = goalEvidence;
        // A check after an edit verifies a different workspace even if the
        // output is identical. Do not credit a write of the same bytes.
        if (name === 'write' || name === 'edit') goalRevision++;
      }
      goalChecks.delete(key);
      if (goalChecks.size >= 64) goalChecks.delete(goalChecks.keys().next().value);
      goalChecks.set(key, { digest, revision: goalRevision, evidence: goalEvidence, succeeded: !failed,
        retryAt: same ? Date.now() + 60_000 : 0 });
    }
    // A duplicate in a parallel batch cannot hide a new result beside it.
    if (goalEvidence !== beforeBatch && goalObstacle === 'repeat') goalObstacle = undefined;
  }

  function goalReportIsStale(summary) {
    const repeated = repeatedGoalReport(summary) || goal.work?.recent?.includes(noteText(summary));
    if (repeated) goalRoundRepeated = true;
    if (goalRoundWorked || (!repeated && !goalObstacle && !goalReported)) {
      goalReported = true;
      return false;
    }
    if (repeated || goalReported) goalObstacle = 'repeat';
    return true;
  }
`
