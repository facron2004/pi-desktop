import { TOOL_TYPES } from './tool-types'

/**
 * Builds the Pi extension that adds the `browser` tool.
 *
 * The browser itself is owned by Electron main (`src/main/browser-use.ts`),
 * because it outlives a conversation and its profile is shared state. This
 * extension is the model-facing half: it forwards one action to the app's
 * token-guarded loopback bridge and turns the answer into a tool result.
 *
 * The bridge URL and token arrive in the child's environment. That is why the
 * source is static: every conversation gets the same file, and the endpoint is
 * read when a tool call happens, not when the module loads. A subagent inherits
 * the environment but never receives this extension in its loadout.
 */
export function browserUseExtension(): string {
  return `${TOOL_TYPES}

const BRIDGE_URL = process.env.PI_DESKTOP_BROWSER_BRIDGE_URL || '';
const BRIDGE_TOKEN = process.env.PI_DESKTOP_BROWSER_BRIDGE_TOKEN || '';
delete process.env.PI_DESKTOP_BROWSER_BRIDGE_URL;
delete process.env.PI_DESKTOP_BROWSER_BRIDGE_TOKEN;
const ACTIONS = [
  'open', 'snapshot', 'screenshot', 'click', 'type', 'press', 'scroll',
  'evaluate', 'tabs', 'switch', 'close', 'back', 'forward', 'reload', 'wait', 'console'
];

function bridgeMissing() {
  return new Error('Browser Use is not available in this process. Turn it on in Settings → Plugins and start a new conversation.');
}

async function callBrowser(action, params, signal) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) throw bridgeMissing();
  const response = await fetch(BRIDGE_URL + '/v1/browser', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + BRIDGE_TOKEN
    },
    body: JSON.stringify({ ...params, action }),
    signal
  });
  let payload;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    throw new Error((payload && payload.error) || ('Browser bridge answered HTTP ' + response.status));
  }
  if (!payload || typeof payload !== 'object') throw new Error('The browser bridge answered nothing.');
  if (payload.error) throw new Error(String(payload.error));
  return payload;
}

export default function (pi) {
  pi.registerTool({
    name: 'browser',
    label: 'Browser',
    description: 'Open a page in the app\\'s right-hand Browser panel and work on it while the reader watches, or drive Chrome or Edge when the Plugins page selects one. Use this instead of the computer tool for web pages, localhost apps and UI checks: it reads the page structure instead of guessing coordinates. Start with open (a URL) or snapshot, then act on the refs it prints. A ref is only valid until the next snapshot, navigation or reload. Click takes a ref or a CSS selector; type focuses a field and inserts text (set clear to replace the current value first, submit to press Enter); press takes a key combo such as enter or ctrl+a; screenshot returns an image; console returns page console messages and uncaught errors, which is how a web app explains why a click did nothing. The in-app panel has one page, so use open rather than tabs, switch or close there. Chrome and Edge run on their own profile, headless unless the reader asked to watch, so they never touch the reader\\'s own browser session.',
    parameters: Type.Object({
      action: Type.Union(ACTIONS.map((name) => Type.Literal(name))),
      url: Type.Optional(Type.String()),
      ref: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 })),
      selector: Type.Optional(Type.String()),
      text: Type.Optional(Type.String()),
      submit: Type.Optional(Type.Boolean()),
      snapshotAfter: Type.Optional(Type.Boolean({
        description: 'Set true on click, type or press to return a fresh page snapshot with the action. Use it when you need the result or new refs. For delayed changes use wait.'
      })),
      clear: Type.Optional(Type.Boolean()),
      key: Type.Optional(Type.String()),
      direction: Type.Optional(Type.Union([
        Type.Literal('up'), Type.Literal('down'), Type.Literal('left'), Type.Literal('right')
      ])),
      amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      expression: Type.Optional(Type.String()),
      targetId: Type.Optional(Type.String()),
      ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 250, maximum: 30000 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }))
    }),
    async execute(_id, params, signal) {
      const action = params.action;
      if (!ACTIONS.includes(action)) throw new Error('Unknown browser action: ' + action);
      const request = {};
      for (const key of ['url', 'ref', 'selector', 'text', 'submit', 'snapshotAfter', 'clear', 'key', 'direction', 'amount', 'expression', 'targetId', 'ms', 'timeoutMs', 'limit']) {
        if (params[key] !== undefined) request[key] = params[key];
      }
      const payload = await callBrowser(action, request, signal);
      const content = [];
      if (typeof payload.text === 'string' && payload.text) {
        content.push({ type: 'text', text: payload.text });
      }
      if (payload.image && typeof payload.image.data === 'string') {
        content.push({
          type: 'image',
          data: payload.image.data,
          mimeType: typeof payload.image.mimeType === 'string' ? payload.image.mimeType : 'image/jpeg'
        });
      }
      if (content.length === 0) content.push({ type: 'text', text: action + ' finished.' });
      return {
        content,
        details: { action, ...(payload.details && typeof payload.details === 'object' ? payload.details : {}) }
      };
    }
  });
}
`
}
