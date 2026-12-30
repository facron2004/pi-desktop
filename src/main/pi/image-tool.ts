import { TOOL_TYPES } from './tool-types'

/**
 * Builds the Pi extension that adds the `generate_image` tool.
 *
 * The generated extension runs inside the Pi process, not in Electron. It calls
 * the local Magpie gateway directly, streams the picture back as an inline
 * image block, and also saves it under the current project's
 * `output/generated/` directory so the model can refer to the file by its
 * absolute path in later turns. The gateway credentials are read at runtime
 * from models.json and never baked into this source.
 */
export function imageToolExtension(): string {
  return `import { readFileSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
${TOOL_TYPES}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_COUNT = 4;
const MAX_IMAGE_RESPONSE_BYTES = Math.ceil((MAX_IMAGE_BYTES * MAX_IMAGE_COUNT * 4) / 3) + 1024 * 1024;
const MAX_IMAGE_ERROR_BYTES = 16 * 1024;

class ImageResponseTooLargeError extends Error {
  constructor() {
    super('Image generation response is too large');
  }
}

async function readBoundedResponseText(response, maxBytes, options) {
  const truncate = Boolean(options && options.truncate === true);
  const contentLength = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length')
    : null;
  if (!truncate && contentLength && /^\\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    if (response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel().catch(() => {});
    }
    throw new ImageResponseTooLargeError();
  }
  const reader = response.body && typeof response.body.getReader === 'function'
    ? response.body.getReader()
    : null;
  if (!reader) {
    const text = await response.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      if (truncate) return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
      throw new ImageResponseTooLargeError();
    }
    return text;
  }
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      if (!value || value.byteLength === 0) continue;
      if (bytes + value.byteLength > maxBytes) {
        if (truncate) {
          const remaining = maxBytes - bytes;
          if (remaining > 0) {
            chunks.push(Buffer.from(value.subarray(0, remaining)));
            bytes += remaining;
          }
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        throw new ImageResponseTooLargeError();
      }
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      bytes += chunk.length;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

function magpieConfig() {
  const fallback = { baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'magpie' };
  try {
    const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), '.pi', 'agent');
    const parsed = JSON.parse(readFileSync(path.join(agentDir, 'models.json'), 'utf8'));
    const provider = parsed?.providers?.magpie;
    if (!provider) return fallback;
    let baseUrl = String(provider.baseUrl || '').trim();
    while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
    const apiKey = String(provider.apiKey || '').trim() || fallback.apiKey;
    if (!baseUrl) return fallback;
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
    return { baseUrl: baseUrl, apiKey: apiKey };
  } catch {
    return fallback;
  }
}

function safeName(prompt) {
  const cleaned = String(prompt || '')
    .toLowerCase()
    .replace(/[^a-z0-9\\u4e00-\\u9fff_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 48) || 'image';
}

function extFor(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  throw new Error('Unsupported image type: ' + mime);
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function projectRoot(cwd) {
  try {
    const root = realpathSync(cwd);
    if (!statSync(root).isDirectory()) throw new Error();
    return root;
  } catch {
    throw new Error('Output directory escapes the project');
  }
}

function configuredOutputDir() {
  const raw = process.env.PI_DESKTOP_IMAGE_OUTPUT_DIR;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return 'output/generated';
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return 'output/generated';
  const normalised = value.replace(/\\\\/g, '/');
  const segments = normalised.split('/').filter(Boolean);
  if (!segments.length || segments.includes('..')) return 'output/generated';
  return normalised;
}

function ensureOutputDir(cwd, expectedRoot) {
  const dir = path.resolve(cwd, configuredOutputDir());
  if (!inside(cwd, dir) || !inside(expectedRoot, projectRoot(cwd))) throw new Error('Output directory escapes the project');
  let current = cwd;
  for (const segment of path.relative(cwd, dir).split(path.sep).filter(Boolean)) {
    const parent = current;
    current = path.join(current, segment);
    let resolved;
    try {
      resolved = realpathSync(current);
    } catch {
      if (!inside(expectedRoot, projectRoot(parent))) throw new Error('Output directory escapes the project');
      try { mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      try { resolved = realpathSync(current); } catch { throw new Error('Output directory escapes the project'); }
    }
    if (!inside(expectedRoot, resolved)) throw new Error('Output directory escapes the project');
    try {
      if (!statSync(resolved).isDirectory()) throw new Error();
    } catch {
      throw new Error('Output directory escapes the project');
    }
  }
  if (!inside(expectedRoot, projectRoot(cwd))) throw new Error('Output directory escapes the project');
  return { cwd: cwd, dir: dir, root: expectedRoot };
}

function outputDir() {
  const cwd = process.cwd();
  return ensureOutputDir(cwd, projectRoot(cwd));
}

function clampN(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(4, Math.max(1, Math.round(n)));
}

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(120000);
  if (!signal) return { signal: timeout, timeout: timeout };
  try {
    return { signal: AbortSignal.any([timeout, signal]), timeout: timeout };
  } catch {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abort, { once: true });
    timeout.addEventListener('abort', abort, { once: true });
    return { signal: controller.signal, timeout: timeout };
  }
}

export default function (pi) {
  pi.registerTool({
    name: 'generate_image',
    label: 'Generate image',
    description: 'Generate an image from a text prompt through the local Magpie gateway. The picture is returned inline AND saved to disk under the project\\'s configured image folder (output/generated by default), so it can be referenced later by its absolute path. Write a detailed prompt: name the subject, the style, the composition, the colours and any exact text that must appear in the picture. Prefer one rich paragraph over a few words; leave the model, size, quality and n at their defaults unless the request needs something specific. Use n only for several variations of the same prompt. After the call, keep your visible reply to a short sentence; do not repeat the prompt or the saved paths — the app shows both in the image card.',
    defaultActive: true,
    annotations: { destructiveHint: false, readOnlyHint: false, openWorldHint: true },
    parameters: Type.Object({
      prompt: Type.String(),
      model: Type.Optional(Type.String()),
      size: Type.Optional(Type.String()),
      n: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
      quality: Type.Optional(Type.String())
    }),
    async execute(_id, params, signal) {
      let config;
      try { config = magpieConfig(); } catch { config = { baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'magpie' }; }
      let timeoutSignal = null;
      try {
        const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
        if (!prompt) throw new Error('Image prompt is required');
        const { cwd, dir, root } = outputDir();
        const modelParam = typeof params.model === 'string' && params.model.trim() ? params.model.trim() : '';
        const body = {
          prompt: prompt,
          n: clampN(params.n),
          size: typeof params.size === 'string' && params.size.trim() ? params.size.trim() : '1024x1024',
          quality: typeof params.quality === 'string' && params.quality.trim() ? params.quality.trim() : 'auto',
          response_format: 'b64_json'
        };
        if (modelParam) body.model = modelParam;
        const req = requestSignal(signal);
        timeoutSignal = req.timeout;
        let response;
        try {
          response = await fetch(config.baseUrl + '/images/generations', {
            method: 'POST',
            redirect: 'error',
            signal: req.signal,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
            body: JSON.stringify(body)
          });
        } catch (error) {
          if (signal && signal.aborted) throw new Error('Image generation was cancelled');
          if (timeoutSignal.aborted || (error && error.name === 'TimeoutError')) {
            throw new Error('Image generation timed out');
          }
          throw new Error('Could not reach the image gateway');
        }
        if (!response.ok) {
          let detail = '';
          try {
            detail = String(
              (await readBoundedResponseText(response, MAX_IMAGE_ERROR_BYTES, { truncate: true })) || ''
            ).trim().slice(0, 500);
          } catch {}
          if (config.apiKey && detail) detail = detail.split(config.apiKey).join('[redacted]');
          throw new Error('Image generation failed (HTTP ' + response.status + ')' + (detail ? ': ' + detail : ''));
        }
        let result;
        try {
          const text = await readBoundedResponseText(response, MAX_IMAGE_RESPONSE_BYTES);
          result = JSON.parse(text);
        } catch (error) {
          if (error instanceof ImageResponseTooLargeError) throw error;
          if (signal && signal.aborted) throw new Error('Image generation was cancelled');
          if (timeoutSignal.aborted || (error && error.name === 'TimeoutError')) {
            throw new Error('Image generation timed out');
          }
          throw new Error('Image generation returned an invalid response');
        }
        const items = result && Array.isArray(result.data) ? result.data.slice(0, MAX_IMAGE_COUNT) : [];
        if (!items.length) throw new Error('Image generation returned no images');
        const paths = [];
        const imageBlocks = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i] || {};
          const b64 = item.b64_json;
          if (typeof b64 !== 'string' || !b64.trim()) throw new Error('Image generation returned an empty image');
          const mime = typeof item.mime_type === 'string' && item.mime_type.trim() ? item.mime_type.trim() : 'image/png';
          if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') throw new Error('Unsupported image type: ' + mime);
          const bytes = Buffer.from(b64.trim(), 'base64');
          if (!bytes.length) throw new Error('Image generation returned an empty image');
          if (bytes.length > MAX_IMAGE_BYTES) throw new Error('Image generation returned an image that is too large');
          const ext = extFor(mime);
          const fileName = safeName(prompt) + '-' + Date.now() + '-' + (i + 1) + '-' + randomBytes(3).toString('hex') + '.' + ext;
          ensureOutputDir(cwd, root);
          const filePath = path.resolve(dir, fileName);
          const relFile = path.relative(cwd, filePath);
          if (!relFile || relFile.startsWith('..') || path.isAbsolute(relFile)) throw new Error('Refusing to write outside the project');
          writeFileSync(filePath, bytes, { flag: 'wx' });
          paths.push(filePath);
          imageBlocks.push({ type: 'image', data: b64.trim(), mimeType: mime });
        }
        const text = 'Generated ' + paths.length + ' image(s):\\n' + paths.map((p) => '- ' + p).join('\\n');
        const usedModel = (result && typeof result.model === 'string' && result.model) || modelParam || '';
        return { content: [{ type: 'text', text: text }, ...imageBlocks], details: { paths: paths, model: usedModel } };
      } catch (error) {
        let shortMessage;
        if (signal && signal.aborted) {
          shortMessage = 'Image generation was cancelled';
        } else if ((timeoutSignal && timeoutSignal.aborted) || (error && error.name === 'TimeoutError')) {
          shortMessage = 'Image generation timed out';
        } else {
          shortMessage = error && error.message ? String(error.message) : String(error);
        }
        if (config.apiKey) shortMessage = shortMessage.split(config.apiKey).join('[redacted]');
        shortMessage = shortMessage.slice(0, 500);
        const text = /^(Image generation|Could not reach the image gateway|Image prompt |Unsupported image type:|Output directory escapes the project|Refusing to write outside the project)/.test(shortMessage)
          ? shortMessage
          : 'Image generation failed: ' + shortMessage;
        return { content: [{ type: 'text', text: text }], isError: true };
      }
    }
  });
}
`
}
