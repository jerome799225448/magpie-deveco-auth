import { createHash, randomBytes, randomUUID } from "node:crypto";

export const DEFAULT_VISION_FALLBACK_MODEL = "Qwen3_5_397B_A17B_w8a8_single";

export const DEFAULT_MODELS = {
  "GLM-5.3": {
    id: "GLM-5.3",
    name: "GLM-5.3",
    family: "GLM",
    limit: { context: 170000, output: 32000 },
    reasoning: true,
    tool_call: true,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      reasoning: true,
      toolcall: true,
      attachment: false,
      input: { text: true },
      output: { text: true },
    },
    cost: { input: 0, output: 0 },
    variants: {
      low: { reasoningEffort: "low" },
      high: { reasoningEffort: "high" },
      max: { reasoningEffort: "max" },
    },
    options: { reasoningEffort: "high" },
  },
  "DeepSeek-V4.1-Flash-1017": {
    id: "DeepSeek-V4.1-Flash-1017",
    name: "DeepSeek-V4.1-Flash-1017",
    family: "DeepSeek",
    limit: { context: 1048576, output: 131072 },
    reasoning: true,
    tool_call: true,
    attachment: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    capabilities: {
      reasoning: true,
      toolcall: true,
      attachment: true,
      input: { text: true, image: true, video: true },
      output: { text: true },
    },
    cost: { input: 0, output: 0 },
    variants: {
      low: { reasoningEffort: "low" },
      high: { reasoningEffort: "high" },
      max: { reasoningEffort: "max" },
    },
    options: { reasoningEffort: "high" },
  },
};

// DevEco Code refuses inference from European timezones (HTTP 451).
const EUROPEAN_TIMEZONES = new Set([
  "Atlantic/Azores", "Atlantic/Canary", "Atlantic/Faroe", "Atlantic/Faeroe",
  "Atlantic/Madeira", "Atlantic/Reykjavik", "Arctic/Longyearbyen",
  "Atlantic/Jan_Mayen", "Africa/Ceuta", "Asia/Nicosia", "Asia/Famagusta",
  "America/Cayenne", "America/Guadeloupe", "America/Marigot",
  "America/Martinique", "America/Miquelon", "America/St_Barthelemy",
  "Indian/Kerguelen", "Indian/Mayotte", "Indian/Reunion", "Pacific/Gambier",
  "Pacific/Marquesas", "Pacific/Noumea", "Pacific/Tahiti", "Pacific/Wallis",
  "Antarctica/DumontDUrville", "America/Danmarkshavn", "America/Nuuk",
  "America/Godthab", "America/Scoresbysund", "America/Thule", "America/Aruba",
  "America/Curacao", "America/Kralendijk", "America/Lower_Princes",
  "America/Anguilla", "America/Cayman", "America/Grand_Turk",
  "America/Montserrat", "America/Tortola", "Atlantic/Bermuda",
  "Atlantic/South_Georgia", "Atlantic/Stanley", "Atlantic/St_Helena",
  "Indian/Chagos", "Pacific/Pitcairn", "Antarctica/Rothera",
  "Antarctica/Troll", "Asia/Yerevan", "Asia/Baku", "Asia/Tbilisi",
  "Asia/Almaty", "Asia/Aqtau", "Asia/Aqtobe", "Asia/Atyrau", "Asia/Oral",
  "Asia/Qostanay", "Asia/Qyzylorda", "Asia/Anadyr", "Asia/Barnaul",
  "Asia/Chita", "Asia/Irkutsk", "Asia/Kamchatka", "Asia/Khandyga",
  "Asia/Krasnoyarsk", "Asia/Magadan", "Asia/Novokuznetsk", "Asia/Novosibirsk",
  "Asia/Omsk", "Asia/Sakhalin", "Asia/Srednekolymsk", "Asia/Tomsk",
  "Asia/Ust-Nera", "Asia/Vladivostok", "Asia/Yakutsk", "Asia/Yekaterinburg",
  "CET", "EET", "WET", "MET", "GB", "GB-Eire", "Eire", "Iceland",
  "Poland", "Portugal", "Turkey", "Asia/Istanbul", "W-SU",
]);

export function europeanTimezone(tz) {
  return typeof tz === "string" && (tz.startsWith("Europe/") || EUROPEAN_TIMEZONES.has(tz));
}

export function localTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export const hex = () => randomUUID().replace(/-/g, "");

export function decodeJwt(token) {
  const part = String(token ?? "").split(".")[1];
  if (!part) return {};
  try {
    const base64Url = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64Url.padEnd(base64Url.length + ((4 - (base64Url.length % 4)) % 4), "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8")) ?? {};
  } catch {
    return {};
  }
}

// --- Session & header helpers ------------------------------------------------

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Normalize an affinity/session id within DevEco's 30-char safe limit. */
export function normalizeAffinityId(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  if (UUID_PATTERN.test(trimmed)) {
    return trimmed.replace(/-/g, "").toLowerCase().slice(0, 30);
  }
  if (trimmed.length <= 30) return trimmed;
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 30);
}

export function upstreamSessionId(value) {
  if (typeof value === "string" && value.startsWith("ses_") && value.length <= 31) {
    return value;
  }
  return `ses_${createHash("sha256").update(String(value)).digest("hex").slice(0, 26)}`;
}

export function newUpstreamTaskId() {
  return `msg_${randomBytes(13).toString("hex")}`;
}

/**
 * Derive a deterministic per-user-message task id (30 chars) so multi-step tool
 * loops for the same user prompt reuse one X-DevEco-Task, matching native CLI.
 */
export function taskOf(sessionId, messages) {
  if (!Array.isArray(messages)) return newUpstreamTaskId();
  const users = messages.filter((m) => m && typeof m === "object" && m.role === "user");
  if (!users.length) return newUpstreamTaskId();
  const digest = createHash("sha256")
    .update(`${sessionId}\n${users.length}\n${JSON.stringify(users.at(-1)?.content ?? "")}`)
    .digest("hex")
    .slice(0, 26);
  return `msg_${digest}`;
}

export function defaultProjectId(seed) {
  return createHash("sha1").update(String(seed || "magpie-deveco")).digest("hex");
}

export function encodeAgentName(value) {
  try {
    return encodeURIComponent(decodeURIComponent(value));
  } catch {
    return encodeURIComponent(value);
  }
}

/**
 * Derive a stable conversation key from the first user message so multi-turn
 * requests reuse the same Chat-Id even when system prompts contain volatile text.
 */
export function conversationKey(body) {
  try {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const firstUser =
      messages.find((m) => m && typeof m === "object" && m.role === "user") ??
      messages[0] ??
      "";
    return createHash("sha256").update(JSON.stringify(firstUser)).digest("hex").slice(0, 32);
  } catch {
    return hex();
  }
}

// --- Model catalog parsing ---------------------------------------------------

const MODALITIES = new Set(["text", "audio", "image", "video", "pdf"]);

export function parseReasoningEfforts(raw) {
  if (typeof raw !== "string") return { levels: [] };
  try {
    const parsed = JSON.parse(raw);
    const items = (v) =>
      Array.isArray(v) ? v.filter((s) => typeof s === "string" && s.length > 0) : [];
    if (Array.isArray(parsed)) return { levels: items(parsed) };
    if (parsed && typeof parsed === "object") {
      const levels = items(parsed.level);
      const def = typeof parsed.default === "string" && levels.includes(parsed.default)
        ? parsed.default
        : undefined;
      return { levels, default: def };
    }
    return { levels: [] };
  } catch {
    return { levels: [] };
  }
}

/**
 * Parse DevEco `/codeGenie/modelConfig` into:
 *   - `models`: public non-blacklisted models for Magpie
 *   - `allModels`: all models including blacklisted ones (e.g. VL fallback)
 *   - `visionModel`: discovered vision-capable fallback model id if any
 */
export function parseModelConfig(body) {
  if (body?.code !== 200 || !Array.isArray(body?.body?.inner_models)) {
    throw new Error("DevEco Code 未返回有效的模型列表");
  }
  const groups = body.body.inner_models;
  let taskMap = {};
  for (const g of groups) {
    if (g?.task_default_model_map && typeof g.task_default_model_map === "object") {
      taskMap = g.task_default_model_map;
    }
  }
  const blacklist = new Set(
    String(taskMap.blacklist ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const allModels = {};
  const models = {};
  for (const group of groups) {
    for (const c of Array.isArray(group?.model_configs) ? group.model_configs : []) {
      const id = typeof c?.model_id === "string" ? c.model_id.trim() : "";
      if (!id || allModels[id]) continue;

      const reasoning = c.thinking_mode === "on";
      const tools = c.tool_call_mode === "tool_calls";
      const rawModalities = Array.isArray(c.input_modalities) ? c.input_modalities : [];
      const filteredModalities = rawModalities.filter((m) => MODALITIES.has(m));
      const inputs = filteredModalities.length ? filteredModalities : ["text"];
      const parsedOutput = typeof c.output === "number" ? c.output : parseInt(c.output, 10);
      const outputLimit = Number.isFinite(parsedOutput) && parsedOutput > 0 ? parsedOutput : 8192;
      const contextLimit = Number(c.context_window) > 0 ? Number(c.context_window) : 32768;
      const e = parseReasoningEfforts(c.reasoning_effort);
      const variants =
        reasoning && e.levels.length
          ? Object.fromEntries(e.levels.map((l) => [l, { reasoningEffort: l }]))
          : undefined;

      const row = {
        id,
        name: id,
        ...(group.group_name_cn || group.group_name
          ? { family: group.group_name_cn || group.group_name }
          : {}),
        limit: { context: contextLimit, output: outputLimit },
        reasoning,
        tool_call: tools,
        attachment: inputs.includes("image"),
        modalities: { input: inputs, output: ["text"] },
        capabilities: {
          reasoning,
          toolcall: tools,
          attachment: inputs.includes("image"),
          input: Object.fromEntries(inputs.map((m) => [m, true])),
          output: { text: true },
        },
        cost: { input: 0, output: 0 },
        ...(variants ? { variants } : {}),
        ...(reasoning && e.default ? { options: { reasoningEffort: e.default } } : {}),
      };

      allModels[id] = row;
      if (!blacklist.has(id)) {
        models[id] = row;
      }
    }
  }

  let visionModel =
    typeof taskMap.ui_verification === "string" && taskMap.ui_verification.trim()
      ? taskMap.ui_verification.trim()
      : null;
  if (!visionModel) {
    // Prefer a dedicated blacklisted VL model if present, else any image-capable model
    const blacklistedVision = Object.values(allModels).find(
      (m) => blacklist.has(m.id) && m.modalities?.input?.includes("image"),
    );
    const anyVision = Object.values(allModels).find((m) =>
      m.modalities?.input?.includes("image"),
    );
    visionModel = blacklistedVision?.id ?? anyVision?.id ?? null;
  }

  return { models, allModels, visionModel, taskMap };
}

// --- OpenAI request normalization --------------------------------------------

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

function forcedToolName(choice) {
  if (typeof choice.function === "object" && choice.function !== null) {
    if (typeof choice.function.name === "string" && choice.function.name) {
      return choice.function.name;
    }
  }
  if (typeof choice.name === "string" && choice.name) return choice.name;
  return null;
}

function narrowTools(tools, name) {
  if (!Array.isArray(tools)) return null;
  const matched = tools.filter((t) => t && typeof t === "object" && t.function?.name === name);
  return matched.length > 0 ? matched : null;
}

export function normalizeOpenAIToolChoice(body) {
  const choice = body.tool_choice;
  if (choice === undefined || typeof choice === "string") return { body, changed: false };
  if (typeof choice !== "object" || choice === null) {
    const rest = { ...body };
    delete rest.tool_choice;
    return { body: rest, changed: true };
  }

  const type = typeof choice.type === "string" ? choice.type : "";
  if (type === "auto" || type === "none" || type === "required") {
    return { body: { ...body, tool_choice: type }, changed: true };
  }

  const name = forcedToolName(choice);
  if (name) {
    const narrowed = narrowTools(body.tools, name);
    if (narrowed) {
      return { body: { ...body, tool_choice: "required", tools: narrowed }, changed: true };
    }
    return { body: { ...body, tool_choice: "auto" }, changed: true };
  }

  return { body: { ...body, tool_choice: "auto" }, changed: true };
}

export function normalizeOpenAIDeveloperRole(body) {
  if (!Array.isArray(body.messages)) return { body, changed: false };
  let changed = false;
  const messages = body.messages.map((msg) => {
    if (msg && typeof msg === "object" && msg.role === "developer") {
      changed = true;
      return { ...msg, role: "system" };
    }
    return msg;
  });
  return changed ? { body: { ...body, messages }, changed: true } : { body, changed: false };
}

export function normalizeOpenAIMaxTokens(body, outputCap) {
  let changed = false;
  const next = { ...body };

  if ("max_completion_tokens" in next) {
    const val = next.max_completion_tokens;
    delete next.max_completion_tokens;
    if (typeof val === "number" && next.max_tokens === undefined) {
      next.max_tokens = val;
    }
    changed = true;
  }

  if (outputCap && typeof next.max_tokens === "number" && next.max_tokens > outputCap) {
    next.max_tokens = outputCap;
    changed = true;
  }

  return { body: next, changed };
}

export function snapEffortToDeclared(value, levels) {
  if (levels.includes(value)) return value;
  const target = EFFORT_ORDER.indexOf(value);
  if (target < 0) return value;

  let best = levels[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const level of levels) {
    const idx = EFFORT_ORDER.indexOf(level);
    if (idx < 0) continue;
    const dist = Math.abs(idx - target);
    if (dist < bestDistance || (dist === bestDistance && idx > EFFORT_ORDER.indexOf(best))) {
      best = level;
      bestDistance = dist;
    }
  }
  return best;
}

export function normalizeOpenAIReasoning(body, modelInfo) {
  let changed = false;
  const next = { ...body };

  if (modelInfo?.reasoning) {
    if (next.thinking === undefined) {
      next.thinking = { type: "enabled" };
      changed = true;
    }
    if (next.reasoning_effort === undefined && modelInfo.options?.reasoningEffort) {
      next.reasoning_effort = modelInfo.options.reasoningEffort;
      changed = true;
    }
  }

  const effort = next.reasoning_effort;
  if (effort !== undefined) {
    if (typeof effort !== "string" || !effort.trim()) {
      delete next.reasoning_effort;
      changed = true;
    } else {
      const value = effort.trim().toLowerCase();
      const declared = modelInfo?.variants ? Object.keys(modelInfo.variants) : null;
      if (declared && declared.length > 0) {
        if (declared.includes(value)) {
          if (value !== effort) {
            next.reasoning_effort = value;
            changed = true;
          }
        } else {
          const snapped = snapEffortToDeclared(value === "off" ? "none" : value, declared);
          if (declared.includes(snapped)) {
            next.reasoning_effort = snapped;
          } else {
            delete next.reasoning_effort;
          }
          changed = true;
        }
      } else if (value === "none" || value === "off") {
        delete next.reasoning_effort;
        next.thinking = { type: "disabled" };
        changed = true;
      } else if (!EFFORT_ORDER.includes(value)) {
        delete next.reasoning_effort;
        changed = true;
      } else if (value !== effort) {
        next.reasoning_effort = value;
        changed = true;
      }
    }
  }

  // Ask DevEco's GLM template to emit reasoning in `reasoning_content` instead of inline `</think>`.
  const modelId = typeof next.model === "string" ? next.model : "";
  const isGlm =
    /^glm/i.test(modelId) ||
    (typeof modelInfo?.family === "string" && /glm/i.test(modelInfo.family));
  if (isGlm && modelInfo?.reasoning !== false) {
    const existingKwargs = next.chat_template_kwargs;
    if (existingKwargs === undefined || (typeof existingKwargs === "object" && existingKwargs !== null)) {
      const kwargs = existingKwargs ?? {};
      if (!("enable_thinking" in kwargs)) {
        next.chat_template_kwargs = { ...kwargs, enable_thinking: true };
        changed = true;
      }
    }
  }

  return { body: next, changed };
}

export function normalizeOpenAIAssistantThink(body) {
  if (!Array.isArray(body.messages)) return { body, changed: false };
  const CLOSE = "</think>";
  let changed = false;
  const messages = body.messages.map((msg) => {
    if (!msg || typeof msg !== "object" || msg.role !== "assistant" || typeof msg.content !== "string") {
      return msg;
    }
    const idx = msg.content.lastIndexOf(CLOSE);
    if (idx < 0) return msg;
    changed = true;
    return { ...msg, content: msg.content.slice(idx + CLOSE.length).trimStart() };
  });
  return changed ? { body: { ...body, messages }, changed: true } : { body, changed: false };
}

// --- Vision fallback routing -------------------------------------------------

function messageHasImage(msg) {
  if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) return false;
  return msg.content.some((p) => p && typeof p === "object" && p.type === "image_url");
}

function anyMessageHasImage(messages) {
  return Array.isArray(messages) && messages.some(messageHasImage);
}

function currentTurnHasImage(messages) {
  if (!Array.isArray(messages)) return false;
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const start = lastAssistant === -1 ? 0 : lastAssistant + 1;
  for (let i = start; i < messages.length; i++) {
    if (messageHasImage(messages[i])) return true;
  }
  return false;
}

function stripImages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((msg) => {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) return msg;
    const content = msg.content.map((p) =>
      p && typeof p === "object" && p.type === "image_url"
        ? { type: "text", text: "[图片]" }
        : p,
    );
    return { ...msg, content };
  });
}

export function applyVisionRouting(body, modelInfo, visionFallbackModel) {
  const requestedModel = typeof body.model === "string" ? body.model : "";
  if (!requestedModel) return { body, upstreamModel: "", changed: false };

  const supportsImage = modelInfo
    ? Boolean(modelInfo.modalities?.input?.includes("image"))
    : !requestedModel.startsWith("GLM");
  if (supportsImage) return { body, upstreamModel: requestedModel, changed: false };

  const messages = body.messages;
  if (currentTurnHasImage(messages) && visionFallbackModel) {
    const routed = { ...body, model: visionFallbackModel };
    delete routed.tools;
    delete routed.tool_choice;
    return { body: routed, upstreamModel: visionFallbackModel, changed: true };
  }

  if (anyMessageHasImage(messages)) {
    return {
      body: { ...body, messages: stripImages(messages) },
      upstreamModel: requestedModel,
      changed: true,
    };
  }

  return { body, upstreamModel: requestedModel, changed: false };
}

const UNSUPPORTED_OPENAI_FIELDS = [
  "store",
  "service_tier",
  "prompt_cache_key",
  "safety_identifier",
  "metadata",
  "user",
];

export function stripUnsupportedFields(body) {
  let changed = false;
  let next = body;
  for (const field of UNSUPPORTED_OPENAI_FIELDS) {
    if (field in next) {
      if (!changed) {
        next = { ...body };
        changed = true;
      }
      delete next[field];
    }
  }
  return { body: next, changed };
}

function scanJsonStringEnd(str, start) {
  let i = start + 1;
  const len = str.length;
  while (i < len) {
    const ch = str.charCodeAt(i);
    if (ch === 92) {
      i += 2; // skip escaped char
      continue;
    }
    if (ch === 34) return i + 1;
    i++;
  }
  return -1;
}

function scanJsonValueEnd(str, start) {
  const len = str.length;
  const first = str.charCodeAt(start);
  if (first === 34) return scanJsonStringEnd(str, start);
  if (first === 123 || first === 91) {
    let depth = 1;
    let i = start + 1;
    while (i < len && depth > 0) {
      const ch = str.charCodeAt(i);
      if (ch === 34) {
        i = scanJsonStringEnd(str, i);
        if (i < 0) return -1;
        continue;
      }
      if (ch === 123 || ch === 91) depth++;
      else if (ch === 125 || ch === 93) depth--;
      i++;
    }
    return depth === 0 ? i : -1;
  }
  let i = start;
  while (i < len) {
    const ch = str.charCodeAt(i);
    if (ch === 44 || ch === 125 || ch === 32 || ch === 9 || ch === 10 || ch === 13) break;
    i++;
  }
  return i > start ? i : -1;
}

function skipWs(str, pos) {
  const len = str.length;
  while (pos < len) {
    const ch = str.charCodeAt(pos);
    if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) break;
    pos++;
  }
  return pos;
}

/**
 * Patch only top-level scalar/object fields on a raw JSON object string without
 * re-serializing untouched large fields such as multi-MB base64 `messages`.
 */
export function patchTopLevelJson(rawJson, updates = {}, removals = new Set()) {
  if (typeof rawJson !== "string") return null;
  let pos = skipWs(rawJson, 0);
  if (rawJson.charCodeAt(pos) !== 123) return null; // '{'
  pos = skipWs(rawJson, pos + 1);

  const entries = [];
  if (rawJson.charCodeAt(pos) !== 125) {
    while (pos < rawJson.length) {
      if (rawJson.charCodeAt(pos) !== 34) return null;
      const keyStart = pos;
      const keyEnd = scanJsonStringEnd(rawJson, keyStart);
      if (keyEnd < 0) return null;
      let key;
      try {
        key = JSON.parse(rawJson.slice(keyStart, keyEnd));
      } catch {
        return null;
      }
      pos = skipWs(rawJson, keyEnd);
      if (rawJson.charCodeAt(pos) !== 58) return null; // ':'
      pos = skipWs(rawJson, pos + 1);
      const valEnd = scanJsonValueEnd(rawJson, pos);
      if (valEnd < 0) return null;
      entries.push({ key, entryStart: keyStart, valEnd });
      pos = skipWs(rawJson, valEnd);
      const sep = rawJson.charCodeAt(pos);
      if (sep === 44) {
        pos = skipWs(rawJson, pos + 1);
        continue;
      }
      if (sep === 125) break;
      return null;
    }
  }

  const slices = [];
  const written = new Set();
  for (const e of entries) {
    if (removals.has(e.key)) continue;
    if (Object.hasOwn(updates, e.key)) {
      if (updates[e.key] !== undefined) {
        slices.push(`${JSON.stringify(e.key)}:${JSON.stringify(updates[e.key])}`);
      }
      written.add(e.key);
      continue;
    }
    slices.push(rawJson.slice(e.entryStart, e.valEnd));
  }

  for (const [k, v] of Object.entries(updates)) {
    if (!written.has(k) && v !== undefined) {
      slices.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`);
    }
  }

  return `{${slices.join(",")}}`;
}

export function normalizeChatRequest(body, modelInfo, visionFallbackModel) {
  let current = body;
  let changed = false;
  let messagesChanged = false;
  let toolsChanged = false;

  const passes = [
    { fn: (b) => stripUnsupportedFields(b), kind: "top" },
    { fn: (b) => normalizeOpenAIAssistantThink(b), kind: "messages" },
    { fn: (b) => normalizeOpenAIDeveloperRole(b), kind: "messages" },
    { fn: (b) => normalizeOpenAIMaxTokens(b, modelInfo?.limit?.output), kind: "top" },
    { fn: (b) => normalizeOpenAIReasoning(b, modelInfo), kind: "top" },
    { fn: (b) => normalizeOpenAIToolChoice(b), kind: "tools" },
  ];

  for (const pass of passes) {
    const res = pass.fn(current);
    if (res.changed) {
      if (pass.kind === "messages") messagesChanged = true;
      if (pass.kind === "tools" && res.body.tools !== current.tools) toolsChanged = true;
      current = res.body;
      changed = true;
    }
  }

  const vision = applyVisionRouting(current, modelInfo, visionFallbackModel);
  if (vision.changed) {
    if (vision.body.messages !== current.messages) messagesChanged = true;
    if (vision.body.tools !== current.tools) toolsChanged = true;
    current = vision.body;
    changed = true;
  }

  return {
    body: current,
    upstreamModel: vision.upstreamModel,
    changed,
    canPatchTopLevel: !messagesChanged && !toolsChanged,
  };
}

export function serializeNormalizedRequest(rawJson, origBody, normalized) {
  if (!normalized.changed) return rawJson;
  if (normalized.canPatchTopLevel) {
    const updates = {};
    const removals = new Set();
    for (const k of Object.keys(origBody)) {
      if (k === "messages" || k === "tools") continue;
      if (!(k in normalized.body)) removals.add(k);
    }
    for (const [k, v] of Object.entries(normalized.body)) {
      if (k === "messages" || k === "tools") continue;
      if (!Object.hasOwn(origBody, k) || origBody[k] !== v) {
        updates[k] = v;
      }
    }
    const patched = patchTopLevelJson(rawJson, updates, removals);
    if (patched !== null) return patched;
  }
  return JSON.stringify(normalized.body);
}

// --- Context overflow & limit error normalization ----------------------------

const KNOWN_ERROR_CODES = new Set([
  "context_length_exceeded",
  "insufficient_quota",
  "insufficient_credit",
  "CreditExhausted",
  "usage_not_included",
  "invalid_prompt",
  "server_is_overloaded",
  "server_error",
]);

const OVERFLOW_TEXT_PATTERNS = [
  /当前对话达到上下文容量上限/,
  /this conversation has reached its limit[.\s]*try again later or start a new chat/i,
  /maximum context length is \d+ tokens/i,
  /prompt is too long/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
];

const CLIENT_COMPACT_PATTERNS = [
  /maximum context length is \d+ tokens/i,
  /prompt is too long/i,
  /exceeds the context window/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
];

const asObject = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : undefined);

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function textParts(payload) {
  const err = asObject(payload.error) ?? payload;
  const param = asObject(err.param);
  return [err.message, param?.originalMessage, payload.message].filter(
    (s) => typeof s === "string" && s.length > 0,
  );
}

export function isContextOverflowPayload(payload) {
  if (typeof payload === "string") {
    return OVERFLOW_TEXT_PATTERNS.some((p) => p.test(payload));
  }
  const obj = asObject(payload);
  if (!obj) return false;
  const err = asObject(obj.error) ?? obj;
  if (err.type === "OverLimitRequestBody") return true;
  if (typeof err.code === "string" && KNOWN_ERROR_CODES.has(err.code)) return false;
  const text = textParts(obj).join("\n");
  return OVERFLOW_TEXT_PATTERNS.some((p) => p.test(text));
}

function overflowMessage(payload) {
  const text = textParts(payload).join("\n\n");
  if (CLIENT_COMPACT_PATTERNS.some((p) => p.test(text))) return text;
  return text
    ? `${text}\n\nInput exceeds the context window of this model.`
    : "Input exceeds the context window of this model.";
}

export function normalizeContextOverflowPayload(payload) {
  if (!isContextOverflowPayload(payload)) return null;
  if (typeof payload === "string") {
    return {
      type: "error",
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        message: overflowMessage({ error: { message: payload } }),
      },
    };
  }
  const obj = asObject(payload);
  if (!obj) return null;
  const nested = asObject(obj.error);
  const source = nested ?? obj;
  const rewritten = {
    ...source,
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: overflowMessage(obj),
  };
  if (nested) return { ...obj, error: rewritten };
  return { type: "error", error: rewritten };
}

export function rewriteContextOverflowSseLine(line) {
  const cr = line.endsWith("\r") ? "\r" : "";
  const body = cr ? line.slice(0, -1) : line;
  const match = /^(\s*data:\s*)(.*)$/.exec(body);
  if (!match || !match[2] || match[2] === "[DONE]") return line;

  const parsed = parseJson(match[2]);
  if (parsed === undefined) return line;
  const normalized = normalizeContextOverflowPayload(parsed);
  if (!normalized) return line;
  return `${match[1]}${JSON.stringify(normalized)}${cr}`;
}

export function rewriteContextOverflowBody(text) {
  const parsed = parseJson(text);
  if (parsed === undefined) return null;
  const normalized = normalizeContextOverflowPayload(parsed);
  return normalized ? JSON.stringify(normalized) : null;
}

const OVER_LIMIT_PATTERNS = [
  /OverLimitRequestBody/i,
  /prompt length/i,
  /maximum input length/i,
  /context length/i,
  /too many tokens/i,
];

export function describeUpstreamLimitError(status, bodyText, model, modelInfo) {
  if (status !== 400 && status !== 413) return null;
  if (!OVER_LIMIT_PATTERNS.some((p) => p.test(bodyText))) return null;
  const label = model || "this model";
  const ctx = modelInfo?.limit?.context;
  const detail = ctx
    ? `DevEco 渠道为 ${label} 声明的上下文上限为 ${ctx.toLocaleString("en-US")} tokens，请精简上下文后重试。`
    : `请求超出 DevEco 渠道对 ${label} 的上下文限制，请精简后重试。`;
  return `DevEco 拒绝了过长的请求。${detail}`;
}

export function appendLimitHint(bodyText, hint) {
  const parsed = parseJson(bodyText);
  if (parsed && typeof parsed === "object") {
    if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return JSON.stringify({
        ...parsed,
        error: { ...parsed.error, message: `${parsed.error.message}\n\n${hint}` },
      });
    }
    if (typeof parsed.message === "string") {
      return JSON.stringify({ ...parsed, message: `${parsed.message}\n\n${hint}` });
    }
  }
  return JSON.stringify({
    error: {
      message: `${bodyText.slice(0, 500)}\n\n${hint}`,
      type: "invalid_request_error",
    },
  });
}
