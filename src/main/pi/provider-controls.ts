/** Reload Pi's registry and warm only the selected local transport, without inference. */
export function providerControlsExtension(): string {
  return String.raw`export default function (pi) {
  // Pi lazy-imports these modules on the first request. Use the same file URL
  // so the process module cache serves that import while the user is typing.
  // No API client, credentials, prompt or connection is needed here.
  const cli = process.env.PI_DESKTOP_BUNDLED_CLI;
  if (cli && cli === process.argv[1]) {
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
