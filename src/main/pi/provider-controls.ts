import { BRANCH_READER } from './branch-reader'

/** Reload Pi's registry and warm only the selected local transport, without inference. */
export function providerControlsExtension(): string {
  return String.raw`export default function (pi) {
  ${BRANCH_READER}

  // A switch between installed and development Pi can change just the three
  // documentation paths. Pi normally folds that update into the first system
  // message. Keep it at the turn where it occurred on the tested route.
  function docsTemplate(section) {
    if (typeof section !== 'string' || !section.startsWith('<docs>\nPi documentation (read only when ') ||
        !section.endsWith('\n</docs>')) return;
    const lines = section.split('\n');
    const location = /^- Main documentation: ((?:[A-Za-z]:[\\/]|\/)[\p{L}\p{N} ._@()\\/-]+)([\\/])README\.md$/u.exec(lines[2]);
    if (!location || location[1].includes('..')) return;
    const [, root, sep] = location;
    if (lines[3] !== '- Additional docs: ' + root + sep + 'docs' ||
        lines[4] !== '- Examples: ' + root + sep + 'examples (extensions, custom tools, SDK)') return;
    return lines.slice(0, 2).concat(lines.slice(5)).join('\n');
  }

  function plainText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return;
    return content.filter(p => p?.type === 'text').map(p => p.text).join('');
  }

  // Pi already folds system updates at context_with_system. Reconstruct only
  // the trailing run of path changes on this branch. Folding even one earlier
  // move back into the head breaks the prefix on a return trip (A -> B -> A).
  const route = { provider: 'magpie', api: 'openai-completions', id: 'marvis/deepseek-v4.1-flash-external' };
  const docsMoves = branchReader(() => ({ moves: [] }), (state, entry) => {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      state.docs = state.previous = state.pending = undefined;
      state.moves.length = 0;
    }
    if (entry.type !== 'message') return;
    const { moves, docs, previous, pending } = state;
    const m = entry.message;
    if (pending) {
      const question = m.role === 'user' && plainText(m.content);
      if (question) moves.push({ ...pending, question });
      else moves.length = 0;
      state.pending = undefined;
    }
    if (m.role === 'system') {
      const current = m.sections?.docs;
      if (docs && current && current !== docs && Object.keys(m.sections).length === 1 &&
          !m.content && !m.toolsAdded?.length && !m.toolsRemoved?.length &&
          previous?.stopReason === 'stop' && previous.provider === route.provider &&
          previous.model === route.id && previous.api === route.api) {
        const template = docsTemplate(current);
        const answer = plainText(previous.content);
        if (answer && template && template === docsTemplate(docs)) state.pending = { original: docs, current, answer };
      }
      if (!state.pending) moves.length = 0;
      if (Object.hasOwn(m.sections ?? {}, 'docs')) state.docs = current;
    }
    state.previous = m.role === 'assistant' ? m : undefined;
  });

  function preserveDocsPrefix({ payload }, ctx) {
    const model = ctx?.model;
    if (model?.provider !== route.provider || model.api !== route.api ||
        model.id !== route.id || model.compat?.supportsMidConvoSystemMessages ||
        payload?.model !== model.id || !Array.isArray(payload.messages)) return;
    const messages = payload.messages;
    const head = messages[0];
    if (head?.role !== 'system' || typeof head.content !== 'string' || messages.length < 4) return;
    const { moves, pending } = docsMoves(ctx.sessionManager);
    if (pending || !moves.length) return;
    const original = moves[0].original;
    const current = moves.at(-1).current;
    if (original !== current && head.content.includes(original)) return;
    const at = head.content.indexOf(current);
    if (at < 0 || at !== head.content.lastIndexOf(current)) return;
    // Index exact answer/question pairs once. Duplicates, missing anchors or
    // reordered messages leave the entire provider payload alone.
    const anchors = new Map();
    for (const move of moves) {
      if (!anchors.has(move.answer)) anchors.set(move.answer, new Map());
      const questions = anchors.get(move.answer);
      if (questions.has(move.question)) return;
      questions.set(move.question, move);
    }
    let matched = 0;
    const updated = [original === current ? head : {
      ...head, content: head.content.slice(0, at) + original + head.content.slice(at + current.length)
    }];
    for (let i = 1; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === 'system' || m.role === 'developer') return;
      if (m.role === 'user' && messages[i - 1].role === 'assistant') {
        const move = anchors.get(plainText(messages[i - 1].content))?.get(plainText(m.content));
        if (move) {
          if (move !== moves[matched]) return;
          updated.push({ role: 'system', content: 'Updated system prompt section "docs":\n\n' + move.current });
          matched++;
        }
      }
      updated.push(m);
    }
    if (matched !== moves.length) return;
    return { ...payload, messages: updated };
  }

  const cli = process.env.PI_DESKTOP_BUNDLED_CLI;
  if (cli && cli === process.argv[1]) {
    pi.on('before_provider_request', preserveDocsPrefix);

    // Pi lazy-imports these modules on the first request. Use the same file URL
    // so the process module cache serves that import while the user is typing.
    // No API client, credentials, prompt or connection is needed here.

    const supported = new Set([
      'openai-completions', 'openai-responses', 'openai-codex-responses',
      'azure-openai-responses', 'anthropic-messages', 'google-generative-ai'
    ]);
    const attempted = new Set();
    async function warm(api) {
      if (!supported.has(api) || attempted.has(api)) return;
      attempted.add(api);
      try {
        const { dirname, join } = await import('node:path');
        const { readdir } = await import('node:fs/promises');
        const { pathToFileURL } = await import('node:url');
        const folder = join(dirname(cli), 'chunks');
        const entries = await readdir(folder, { withFileTypes: true });
        const matches = entries.filter(entry => entry.isFile() &&
          entry.name.startsWith(api + '-') && /^[A-Z0-9]{8}\.js$/.test(entry.name.slice(api.length + 1)));
        // Unrecognized bundle layouts and ambiguous builds stay on Pi's own path.
        if (matches.length === 1) await import(pathToFileURL(join(folder, matches[0].name)).href);
      } catch {
        attempted.delete(api);
      }
    }
    // Leave the initial get_state and any immediate send alone. A fast send
    // uses Pi's normal import. Do not keep a closing runtime alive for this.
    let timer;
    const cancel = () => { clearTimeout(timer); timer = undefined; };
    function schedule(api) {
      cancel();
      if (!supported.has(api) || attempted.has(api)) return;
      timer = setTimeout(() => { void warm(api).catch(() => {}); }, 150);
      timer.unref();
    }
    pi.on('session_start', (_event, ctx) => schedule(ctx.model?.api));
    pi.on('model_select', event => schedule(event.model?.api));
    pi.on('before_agent_start', cancel);
    pi.on('session_shutdown', cancel);
  }
  pi.registerCommand('desktop-refresh-models', {
    description: 'Reload provider configuration from the desktop app',
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) throw new Error('Provider changes will apply to a new conversation while the agent is working');
      await ctx.modelRegistry.refresh({ allowNetwork: false });
      const error = ctx.modelRegistry.getError();
      if (error) throw new Error(error);
    }
  });
}
`
}
