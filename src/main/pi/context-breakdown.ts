import { CONTEXT_BREAKDOWN_STATUS_KEY } from '@shared/types'

/**
 * Observe the provider payload at Pi's extension hook and publish only counts,
 * detect silent upstream context-window truncation that destroys prefix cache,
 * and let Pi's built-in CacheWarmer keep long active turns warm for Flash /
 * unpriced models when a model configures a prompt-cache TTL.
 *
 * This extension never changes provider payloads or exposes their contents.
 */
export function contextBreakdownExtension(): string {
  const statusKey = JSON.stringify(CONTEXT_BREAKDOWN_STATUS_KEY)
  return `const STATUS_KEY = ${statusKey};

const SYSTEM_KEYS = new Set(["system", "systeminstruction", "system_instruction", "system_prompt", "instructions", "developer"]);
const TOOL_KEYS = new Set(["tools", "toolconfig", "tool_config", "tool_definitions", "functions", "functiondeclarations", "function_declarations"]);
const MESSAGE_KEYS = new Set(["messages", "contents", "input", "prompt", "conversation"]);
const MEDIA_KEYS = new Set(["data", "url", "uri", "bytes", "base64", "inline_data", "inlinedata", "image_url", "imageurl"]);

const MEDIA_RE = /image|audio|video/i;
const MIN_TRUNCATION_PROMPT_TOKENS = 64000;
const MAX_TRUNCATION_GAP_MS = 240000;
const MIN_SENT_GROWTH_CHARS = 2000;
const MIN_STREAMING_WARM_TOKENS = 24000;

function keyName(value) {
  return String(value).toLowerCase().replace(/[^a-z_]/g, "");
}

function measure(value, key = "", insideMedia = false) {
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) {
    let sum = 0;
    for (let i = 0; i < value.length; i += 1) sum += measure(value[i], key, insideMedia);
    return sum;
  }
  if (!value || typeof value !== "object") return 0;
  const rawKind = value.type || value.mimeType || value.mime_type;
  const media = insideMedia ||
    (key !== "" && MEDIA_RE.test(key)) ||
    (rawKind !== undefined && rawKind !== null && MEDIA_RE.test(String(rawKind)));
  let chars = 0;
  for (const name in value) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) continue;
    if (media && MEDIA_KEYS.has(keyName(name))) continue;
    chars += name.length + measure(value[name], name, media);
  }
  return chars;
}

function estimate(chars) {
  return chars > 0 ? Math.ceil(chars / 4) : 0;
}

/**
 * Linear, allocation-free non-media char counters for outbound conversation
 * messages. Separates visible conversation content from reasoning fields so
 * client-side reasoning pruning cannot be mistaken for upstream truncation.
 */
function quickMessageChars(payload) {
  if (!payload || typeof payload !== "object") return { visible: 0, total: 0 };
  const list = Array.isArray(payload.messages)
    ? payload.messages
    : Array.isArray(payload.input)
      ? payload.input
      : Array.isArray(payload.contents)
        ? payload.contents
        : null;
  if (!list) return { visible: 0, total: 0 };
  let visible = 0;
  let reasoning = 0;
  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    if (!msg || typeof msg !== "object") continue;
    const role = typeof msg.role === "string" ? msg.role.toLowerCase() : "";
    if (role === "system" || role === "developer") continue;
    if (typeof msg.content === "string") {
      visible += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (let j = 0; j < msg.content.length; j += 1) {
        const block = msg.content[j];
        if (!block || typeof block !== "object") continue;
        if (typeof block.text === "string") visible += block.text.length;
        else if (typeof block.thinking === "string") reasoning += block.thinking.length;
        else if (typeof block.content === "string") visible += block.content.length;
        else if (block.type === "tool_use" && block.input && typeof block.input === "object") {
          visible += measure(block.input);
        }
      }
    }
    if (Array.isArray(msg.parts)) {
      for (let j = 0; j < msg.parts.length; j += 1) {
        const part = msg.parts[j];
        if (part && typeof part.text === "string") {
          if (part.thought === true) reasoning += part.text.length;
          else visible += part.text.length;
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (let j = 0; j < msg.tool_calls.length; j += 1) {
        const tc = msg.tool_calls[j];
        if (!tc || typeof tc !== "object") continue;
        if (typeof tc.function?.name === "string") visible += tc.function.name.length;
        if (typeof tc.function?.arguments === "string") visible += tc.function.arguments.length;
        if (typeof tc.custom?.input === "string") visible += tc.custom.input.length;
      }
    }
    if (typeof msg.reasoning_content === "string") reasoning += msg.reasoning_content.length;
    if (typeof msg.reasoning === "string") reasoning += msg.reasoning.length;
    if (typeof msg.reasoning_text === "string") reasoning += msg.reasoning_text.length;
  }
  return { visible, total: visible + reasoning };
}

function collect(payload, skipMessageBodies = false) {
  const parts = { system: 0, tools: 0, messages: 0, hasSystem: false, hasTools: false, hasMessages: false };

  function addMessage(message) {
    const rawRole = message && (message.role || message.type);
    const role = typeof rawRole === "string" ? rawRole.toLowerCase() : "";
    if (role === "system" || role === "developer") {
      parts.hasSystem = true;
      parts.system += measure(message.content ?? message.parts ?? message.text ?? message);
    } else {
      parts.hasMessages = true;
      if (!skipMessageBodies) parts.messages += measure(message);
    }
  }

  function visit(value, key = "") {
    const name = keyName(key);
    if (SYSTEM_KEYS.has(name)) {
      parts.hasSystem = true;
      parts.system += measure(value, key);
      return;
    }
    if (TOOL_KEYS.has(name)) {
      parts.hasTools = true;
      parts.tools += measure(value, key);
      return;
    }
    if (MESSAGE_KEYS.has(name)) {
      parts.hasMessages = true;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) addMessage(value[i]);
      } else if (!skipMessageBodies) {
        parts.messages += measure(value, key);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) visit(value[i]);
    } else if (value && typeof value === "object") {
      for (const childKey in value) {
        if (Object.prototype.hasOwnProperty.call(value, childKey)) visit(value[childKey], childKey);
      }
    }
  }

  visit(payload);
  return parts;
}

export default function registerContextBreakdown(pi) {
  let pendingRequest = null;
  let lastTurn = null;
  const warnedModels = new Set();

  function resetTruncationTracking() {
    pendingRequest = null;
    lastTurn = null;
  }

  // An answer stopped on the output cap loses its visible text while
  // reasoning burned most of the budget: the honest reading is a route whose
  // maxTokens is too small for the requested thinking level, not a model
  // failure. Warn once per model and session, and only when reasoning actually
  // ate the room (a plain long answer hitting its cap is a different problem).
  const outputCapWarned = new Set();
  pi.on("session_start", () => {
    resetTruncationTracking();
    warnedModels.clear();
    outputCapWarned.clear();
  });
  pi.on("session_tree", resetTruncationTracking);
  pi.on("session_switch", () => {
    resetTruncationTracking();
    warnedModels.clear();
  });
  pi.on("session_compact", resetTruncationTracking);

  pi.on("before_provider_request", (event, ctx) => {
    try {
      const usage = ctx.getContextUsage();
      const total = typeof usage?.tokens === "number" && usage.tokens > 0 ? usage.tokens : null;
      // When Pi already knows total context tokens (every turn after the first),
      // conversationMessages is derived as \`total - systemPrompt - toolDefinitions\`,
      // so walking the full messages array would be discarded work.
      const parts = collect(event.payload, total !== null);
      const sent = quickMessageChars(event.payload);
      const model = ctx?.model;
      pendingRequest = {
        modelKey: (model?.provider || "") + "/" + (model?.id || ""),
        contextWindow: typeof model?.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : 0,
        maxTokens: typeof model?.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : 0,
        prefixKey: parts.system + ":" + parts.tools,
        visibleChars: sent.visible,
        totalSentChars: sent.total
      };
      if (!parts.hasSystem && !parts.hasTools && !parts.hasMessages) return;
      let systemPrompt = parts.hasSystem ? estimate(parts.system) : null;
      let toolDefinitions = parts.hasTools ? estimate(parts.tools) : null;
      const known = (systemPrompt ?? 0) + (toolDefinitions ?? 0);
      const scale = total !== null && known > total && known > 0 ? total / known : 1;
      if (systemPrompt !== null) systemPrompt = Math.round(systemPrompt * scale);
      if (toolDefinitions !== null) toolDefinitions = Math.round(toolDefinitions * scale);
      const knownRows = (systemPrompt ?? 0) + (toolDefinitions ?? 0);
      const conversationMessages = parts.hasMessages
        ? total === null ? estimate(parts.messages) : Math.max(0, total - knownRows)
        : null;
      // The reading this split belongs to. The panel may show a newer one, so
      // the rows travel with the number they add up to instead of claiming to
      // be that number themselves.
      const describedTotal = total ?? (
        (systemPrompt ?? 0) + (toolDefinitions ?? 0) + (conversationMessages ?? 0)
      );
      ctx.ui.setStatus(STATUS_KEY, JSON.stringify({
        systemPrompt,
        toolDefinitions,
        conversationMessages,
        total: describedTotal
      }));
    } catch (error) {
      console.error("[pi-desktop] context breakdown could not be read:", error);
    }
  });

  pi.on("message_end", (event, ctx) => {
    const msg = event?.message;
    if (!msg || msg.role !== "assistant") return;
    const req = pendingRequest;
    pendingRequest = null;
    if (msg.stopReason === "error" || msg.stopReason === "aborted") return;
    const usage = msg.usage;
    if (!usage || typeof usage !== "object") return;
    const input = typeof usage.input === "number" && Number.isFinite(usage.input) ? Math.max(0, usage.input) : 0;
    const cacheRead = typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) ? Math.max(0, usage.cacheRead) : 0;
    const cacheWrite = typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) ? Math.max(0, usage.cacheWrite) : 0;
    const promptTokens = input + cacheRead + cacheWrite;
    if (promptTokens <= 0) return;

    const modelKey = (msg.provider || ctx?.model?.provider || "") + "/" + (msg.model || ctx?.model?.id || "");
    const now = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : Date.now();
    if (!req || req.modelKey !== modelKey || modelKey === "/") {
      lastTurn = null;
      return;
    }

    if (msg.stopReason === "length" && !outputCapWarned.has(modelKey)) {
      const output = typeof usage.output === "number" && Number.isFinite(usage.output) ? Math.max(0, usage.output) : 0;
      const reasoning = typeof usage.reasoning === "number" && Number.isFinite(usage.reasoning) ? Math.max(0, usage.reasoning) : 0;
      if (output > 0 && reasoning >= output * 0.6 && req.maxTokens > 0) {
        outputCapWarned.add(modelKey);
        if (ctx?.hasUI) {
          ctx.ui?.notify?.(
            "Answer cut off at " + req.maxTokens + " output tokens, " + Math.round((reasoning / output) * 100) +
              "% of them private reasoning. Raise this model's maxTokens in settings (or lower its thinking level) so reasoning cannot eat the whole answer.",
            "warning"
          );
        }
      }
    }

    if (
      lastTurn &&
      lastTurn.modelKey === modelKey &&
      lastTurn.prefixKey === req.prefixKey &&
      now - lastTurn.at >= 0 &&
      now - lastTurn.at <= MAX_TRUNCATION_GAP_MS &&
      lastTurn.promptTokens >= MIN_TRUNCATION_PROMPT_TOKENS &&
      lastTurn.visibleChars > 0 &&
      req.visibleChars > lastTurn.visibleChars + MIN_SENT_GROWTH_CHARS &&
      req.totalSentChars > lastTurn.totalSentChars + MIN_SENT_GROWTH_CHARS &&
      promptTokens < lastTurn.promptTokens &&
      lastTurn.cacheRead >= lastTurn.promptTokens * 0.7 &&
      cacheRead <= promptTokens * 0.35 &&
      (req.contextWindow === 0 || promptTokens < req.contextWindow * 0.85)
    ) {
      if (!warnedModels.has(modelKey)) {
        warnedModels.add(modelKey);
        const ceilingK = Math.round(Math.max(lastTurn.promptTokens, promptTokens) / 1000);
        const configured = req.contextWindow > 0
          ? " (configured window: " + Math.round(req.contextWindow / 1000) + "K)"
          : "";
        if (ctx?.hasUI) {
          ctx.ui?.notify?.(
            "Prompt cache dropped: provider appears to silently truncate context near ~" + ceilingK + "K tokens" + configured + ". Run /compact or lower this model's contextWindow to keep cache hits high.",
            "warning"
          );
        }
      }
    }

    lastTurn = {
      modelKey,
      prefixKey: req.prefixKey,
      visibleChars: req.visibleChars,
      totalSentChars: req.totalSentChars,
      promptTokens,
      cacheRead,
      at: now
    };
  });

  // Pi's built-in CacheWarmer skips models whose per-miss dollar savings fall
  // under $0.05 (including Flash and unpriced/token-plan models). During active
  // streaming/tool runs (continuationProbability === 1), keeping large warm
  // prompts alive across 5+ minute thinking or tool steps prevents full-prefix
  // cache misses without ever firing while idle.
  pi.on("cache_warming_decision", (event, ctx) => {
    if (!event || event.action !== "stop") return;
    if (event.continuationProbability !== 1) return;
    if (
      typeof event.warmCost !== "number" ||
      typeof event.missCost !== "number" ||
      !Number.isFinite(event.warmCost) ||
      !Number.isFinite(event.missCost) ||
      event.warmCost > event.missCost
    ) {
      return;
    }
    const usage = ctx?.getContextUsage?.();
    if (typeof usage?.tokens !== "number" || usage.tokens < MIN_STREAMING_WARM_TOKENS) return;
    return { action: "warm" };
  });
}
`
}
