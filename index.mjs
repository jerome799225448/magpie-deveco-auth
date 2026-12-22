/**
 * 华为 DevEco Code (CodeGenie) magpie 供应商插件
 *
 * - 支持华为账号浏览器 OAuth 登录（127.0.0.1 回调）与手动导入 JWT Token
 * - 自动在到期前续期 accessToken，并在 401 时尝试单次无感刷新重试
 * - 动态同步账号可用模型（/codeGenie/modelConfig），支持推理档位与多模态标注
 * - 修复 DevEco 网关兼容性问题：developer 角色降级、tool_choice 对象转枚举、
 *   max_completion_tokens 转换与输出上限钳制、GLM inline </think> 拆分、
 *   纯文本模型遇图自动降级至视觉模型、OverLimitRequestBody 上下文溢出报错重写、
 *   每轮结束调用 exitSessionQueue 释放服务端并发队列槽位
 * - 用量面板显示积分余额（credit/query）或小时/周/月额度窗口（queryUsageQuota）
 */

import { createDecipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MODELS,
  DEFAULT_VISION_FALLBACK_MODEL,
  appendLimitHint,
  conversationKey,
  decodeJwt,
  defaultProjectId,
  describeUpstreamLimitError,
  europeanTimezone,
  hex,
  localTimezone,
  normalizeAffinityId,
  normalizeChatRequest,
  parseModelConfig,
  rewriteContextOverflowBody,
  rewriteContextOverflowSseLine,
  serializeNormalizedRequest,
  taskOf,
  upstreamSessionId,
} from "./normalize.mjs";

const PROVIDER = "deveco";
const NPM = "@ai-sdk/openai-compatible";
const CLIENT_VERSION = "0.3.1";
const APP_ID = "1008";
const ACCESS_MS = 30 * 60 * 1000;
const REFRESH_LEAD_MS = 5 * 60 * 1000;
const LOGIN_WAIT_MS = 10 * 60 * 1000;
const UPSTREAM_IDLE_TIMEOUT_MS = 120_000;
const QUEUE_RETRY_DELAY_MS = 800;
const PORTS = [10101, 34567, 34568, 34569, 34570];

const AUTH_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "accept-language": "zh-CN",
};

const ENDPOINTS = {
  studio: "https://cn.devecostudio.huawei.com",
};

const maasBase = () => `${ENDPOINTS.studio}/sse/codeGenie/maas/v2`;

const MAINLAND_ONLY =
  "DevEco Code 仅面向中国大陆地区提供服务，不支持欧洲时区发起请求。";
const CHINA_ACCOUNT_ONLY = "DevEco Code 仅支持中国大陆地区的华为账号。";
const REAL_NAME_REQUIRED =
  "该华为账号尚未完成实名认证，请先完成华为账号实名认证后再重新登录。";

const expiredError = (message) => Object.assign(new Error(message), { signIn: "expired" });

// --- Loopback OAuth callback server ------------------------------------------

function listenOn(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

async function listenLoopback(ports = PORTS) {
  let lastErr;
  for (const port of ports) {
    try {
      return await listenOn(port);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `登录回调端口 ${ports.join(", ")} 均被占用（请检查是否同时在 DevEco Code 中登录）: ${
      lastErr?.message ?? lastErr
    }`,
  );
}

function readReqBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => resolve(body));
    req.on("error", () => resolve(body));
  });
}

function waitForCallback(server, { state, timeoutMs = LOGIN_WAIT_MS, signal } = {}) {
  const successUrl = `${ENDPOINTS.studio}/console/DevEcoCode/loginSuccess`;
  const failedUrl = `${ENDPOINTS.studio}/console/DevEcoCode/loginFailed`;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      fn(value);
    };

    const onAbort = () => finish(reject, new Error("登录已取消"));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });

    const timer = setTimeout(
      () => finish(reject, new Error(`登录超时：${Math.round(timeoutMs / 1000)} 秒内未收到浏览器回调`)),
      timeoutMs,
    );

    server.on("request", async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404);
        return res.end("Not Found");
      }

      const body = req.method === "POST" ? await readReqBody(req) : "";
      const params = body.trim() ? new URLSearchParams(body) : url.searchParams;
      const go = (location) => {
        res.writeHead(302, { Location: location });
        res.end();
      };

      if (params.get("code") !== state) {
        res.writeHead(400);
        return res.end("Bad Request");
      }

      const quit = params.get("quit");
      if (quit === "true" || quit === "access_denied") {
        go(failedUrl);
        return finish(reject, new Error("用户在浏览器中取消了华为账号授权"));
      }

      const tempToken = params.get("tempToken");
      const siteId = params.get("siteId");
      if (!tempToken || !siteId) {
        go(failedUrl);
        return finish(reject, new Error("登录回调缺少 tempToken 或 siteId"));
      }
      if (siteId !== "1") {
        go(failedUrl);
        return finish(reject, new Error(CHINA_ACCOUNT_ONLY));
      }

      go(successUrl);
      finish(resolve, tempToken);
    });
  });
}

// --- Huawei auth endpoints ---------------------------------------------------

async function authGet(fetchImpl, url, headers = {}) {
  const res = await fetchImpl(url, {
    headers: { ...AUTH_HEADERS, ...headers },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

async function jwtFor(fetchImpl, tempToken) {
  const q = new URLSearchParams({
    tempToken: String(tempToken).split("&")[0],
    site: "CN",
    version: "1.0.0",
    appid: APP_ID,
  });
  const { status, text } = await authGet(
    fetchImpl,
    `${ENDPOINTS.studio}/authrouter/auth/api/temptoken/check?${q}`,
  );
  if (status !== 200) {
    throw new Error(`华为登录交换 JWT 失败（HTTP ${status}）`);
  }
  const jwt = text.trim();
  if (jwt.split(".").length !== 3) {
    throw new Error("华为登录未返回合法的 JWT Token");
  }
  return jwt;
}

async function checkJwt(fetchImpl, jwt, refresh) {
  const { status, text } = await authGet(
    fetchImpl,
    `${ENDPOINTS.studio}/authrouter/auth/api/jwToken/check`,
    {
      refresh: refresh ? "true" : "false",
      jwtToken: jwt,
    },
  );
  if (status === 401 || status === 403) {
    throw expiredError(`华为账号登录已失效（HTTP ${status}），请重新登录`);
  }
  if (status !== 200) {
    throw new Error(`华为账号令牌校验失败（HTTP ${status}）`);
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("华为账号令牌校验返回了非 JSON 响应");
  }

  const info = body?.userInfo;
  if (!body?.status || !info?.accessToken) {
    throw expiredError("华为账号会话已失效，请重新登录");
  }

  const nationalCode = String(info.nationalCode ?? "").trim().toUpperCase();
  if (nationalCode && nationalCode !== "CN") {
    throw expiredError(CHINA_ACCOUNT_ONLY);
  }

  const parseRealNameFlag = (val) => {
    if (val === undefined || val === null) return null;
    if (val === true || val === 1) return true;
    const s = String(val).trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return true;
    return false;
  };

  return {
    access: info.accessToken,
    refreshToken: info.refreshToken ?? "",
    realName: parseRealNameFlag(info.realName),
    nationalCode: nationalCode || "CN",
  };
}

function aesGcmDecrypt(key, ciphertextB64, ivB64, authTagB64) {
  const iv = Buffer.from(String(ivB64 ?? ""), "base64");
  const authTag = Buffer.from(String(authTagB64 ?? ""), "base64");
  const ciphertext = Buffer.from(String(ciphertextB64 ?? ""), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function readLocalDevEcoJwt({ env = process.env, home = homedir() } = {}) {
  const literalCfg = join(home, ".config");
  const devecoDirs = [
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "deveco")] : []),
    join(literalCfg, "deveco"),
    ...(env.APPDATA ? [join(env.APPDATA, "deveco")] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "deveco")] : []),
  ];

  // 1. DevEco Code CLI encrypted store (token.dek + keys/<kekId>.bin + token.enc)
  for (const dir of new Set(devecoDirs)) {
    const dekInfo = await readJsonSafe(join(dir, "token.dek"));
    if (!dekInfo?.kekId || !dekInfo?.encryptedDek || !dekInfo?.iv || !dekInfo?.authTag) continue;
    const kekId = String(dekInfo.kekId);
    if (!/^[a-zA-Z0-9._-]+$/.test(kekId)) continue;

    let kek;
    try {
      kek = await readFile(join(dir, "keys", `${kekId}.bin`));
    } catch {
      continue;
    }
    if (kek.length !== 32) continue;

    try {
      let dek = aesGcmDecrypt(kek, dekInfo.encryptedDek, dekInfo.iv, dekInfo.authTag);
      if (dek.length !== 32) {
        const decoded = Buffer.from(dek.toString("utf8").trim(), "base64");
        if (decoded.length === 32) dek = decoded;
      }
      if (dek.length !== 32) continue;

      const enc = await readJsonSafe(join(dir, "token.enc"));
      if (!enc?.ciphertext || !enc?.iv || !enc?.authTag) continue;
      const jwt = aesGcmDecrypt(dek, enc.ciphertext, enc.iv, enc.authTag).toString("utf8").trim();
      if (jwt.split(".").length === 3) {
        return { jwt, source: join(dir, "token.enc") };
      }
    } catch {
      continue;
    }
  }

  // 2. Plaintext JWT stores (opencode-deveco / ts-login)
  const plainCandidates = [
    ...(env.OPENCODE_CONFIG_DIR
      ? [join(env.OPENCODE_CONFIG_DIR, "opencode-deveco", "token.json")]
      : []),
    ...(env.XDG_CONFIG_HOME
      ? [join(env.XDG_CONFIG_HOME, "opencode", "opencode-deveco", "token.json")]
      : []),
    join(literalCfg, "opencode", "opencode-deveco", "token.json"),
    join(literalCfg, "ts-login", "JWT.json"),
  ];
  for (const filePath of new Set(plainCandidates)) {
    const data = await readJsonSafe(filePath);
    const jwt = extractJwtInput(data?.jwtToken ?? data?.jwt ?? data?.refresh ?? "");
    if (jwt.split(".").length === 3) {
      return { jwt, source: filePath };
    }
  }

  return null;
}

function readLocalImprovementEnabled({ env = process.env, home = homedir(), userId = "" } = {}) {
  const stateDirs = [
    ...(env.XDG_STATE_HOME ? [join(env.XDG_STATE_HOME, "deveco")] : []),
    join(home, ".local", "state", "deveco"),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "deveco")] : []),
  ];

  // 0.3.1+ 按账号 userId 哈希优先读取 improvement-consent.json
  const uid = String(userId ?? "").trim();
  if (uid) {
    const acctHash = createHash("sha256").update(uid).digest("hex").slice(0, 16);
    for (const dir of new Set(stateDirs)) {
      try {
        const consent = JSON.parse(readFileSync(join(dir, "improvement-consent.json"), "utf8"));
        const entry = consent?.accounts?.[acctHash];
        if (typeof entry?.granted === "boolean") {
          return entry.granted;
        }
      } catch {
        continue;
      }
    }
  }

  for (const dir of new Set(stateDirs)) {
    try {
      const data = JSON.parse(readFileSync(join(dir, "kv.json"), "utf8"));
      if (typeof data?.deveco_tool_improvement_enabled === "boolean") {
        return data.deveco_tool_improvement_enabled;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function extractJwtInput(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const candidate = parsed?.jwtToken ?? parsed?.jwt ?? parsed?.refresh ?? "";
      if (typeof candidate === "string") return candidate.trim();
    } catch {
      // Fall through to raw check
    }
  }
  return trimmed;
}

async function probeModelAccess(fetchImpl, access) {
  try {
    const res = await fetchImpl(
      `${ENDPOINTS.studio}/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.${CLIENT_VERSION}`,
      {
        headers: {
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return false;
    const body = await res.json().catch(() => null);
    return body?.code === 200;
  } catch {
    return false;
  }
}

async function signedIn(fetchImpl, jwt, now = Date.now()) {
  let check = await checkJwt(fetchImpl, jwt, false);
  // 华为未传 refresh=true 时可能返回创建 JWT 时的旧缓存实名状态，与 DevEco Code 一致重试一次
  if (check.realName === false) {
    check = await checkJwt(fetchImpl, jwt, true);
  }
  // 部分账号 realName 字段可能滞后或缺失；用 modelConfig 实际探活兜底，避免误拦已实名账号
  if (check.realName === false) {
    const ok = await probeModelAccess(fetchImpl, check.access);
    if (!ok) {
      throw new Error(REAL_NAME_REQUIRED);
    }
  }
  const { access } = check;
  const claims = decodeJwt(jwt);
  const userId =
    typeof claims.userId === "string" || typeof claims.userId === "number"
      ? String(claims.userId)
      : "";
  const username = typeof claims.userName === "string" ? claims.userName.trim() : "";
  const accountId = username || userId;
  return {
    type: "success",
    access,
    refresh: jwt,
    expires: now + ACCESS_MS,
    ...(accountId ? { accountId } : {}),
    ...(userId ? { uid: userId } : {}),
    ...(username
      ? {
          username,
          metadata: { email: username, userName: username, ...(userId ? { userId } : {}) },
        }
      : userId
        ? { metadata: { userId } }
        : {}),
  };
}

// --- Response wrappers & idle timeout ----------------------------------------

function createIdleBudget(idleMs, externalSignal) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;

  const onExternalAbort = () => {
    clearTimer();
    controller.abort(externalSignal?.reason);
  };

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const touch = () => {
    clearTimer();
    if (controller.signal.aborted || !(idleMs > 0)) return;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`DevEco 上游空闲超时（${Math.round(idleMs / 1000)} 秒未返回数据）`));
    }, idleMs);
  };

  const done = () => {
    clearTimer();
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  };

  touch();
  return {
    signal: controller.signal,
    touch,
    done,
    isTimedOut: () => timedOut,
  };
}

function sleepAbortable(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function wrapStreamingResponse(res, onEnd, onTouch) {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      onEnd();
    } catch {}
  };

  if (!res.body) {
    finish();
    return res;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";

  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (pending) {
            controller.enqueue(encoder.encode(rewriteContextOverflowSseLine(pending)));
            pending = "";
          }
          finish();
          controller.close();
          return;
        }
        onTouch?.();
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        if (lines.length) {
          const rewritten = lines.map((line) => rewriteContextOverflowSseLine(line)).join("\n") + "\n";
          controller.enqueue(encoder.encode(rewritten));
        }
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

const BUSY_OVERLOAD_RE = /当前内置模型服务繁忙|服务繁忙|ModelServiceError|QueueCapacityExceeded|QueueFull|QueueExceeded/i;
const USER_RATE_LIMIT_RE = /UserRateLimit/i;
const ACCOUNT_BANNED_RE = /ModerationBannedWords|异常使用记录|产品封禁|temporarily suspended/i;

function resolveRefusalStatus(parsed, httpStatus = 0) {
  if (!parsed || typeof parsed !== "object") {
    return { status: 0, waitingInLine: false, skipRetry: false };
  }
  const errObj =
    parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? parsed.error
      : parsed;
  const errType = typeof errObj.type === "string" ? errObj.type : "";
  const errMsg = typeof errObj.message === "string" ? errObj.message : "";
  const combined = `${errType} ${errMsg}`;
  const rawCode = Number(errObj.code);
  const isWaiting =
    errType === "WaitingInLine" ||
    ((rawCode === 406 || httpStatus === 406) && /WaitingInLine|排队|队列/i.test(combined));
  if (isWaiting) {
    return { status: 429, waitingInLine: true, skipRetry: true };
  }
  if (ACCOUNT_BANNED_RE.test(combined)) {
    return { status: 403, waitingInLine: false, skipRetry: true };
  }
  if (
    (httpStatus === 403 || rawCode === 403 || USER_RATE_LIMIT_RE.test(errType)) &&
    USER_RATE_LIMIT_RE.test(combined)
  ) {
    return { status: 429, waitingInLine: false, skipRetry: true };
  }
  if (
    (httpStatus === 403 || rawCode === 403 || BUSY_OVERLOAD_RE.test(errType)) &&
    BUSY_OVERLOAD_RE.test(combined)
  ) {
    return { status: 503, waitingInLine: false, skipRetry: false };
  }
  if (Number.isInteger(rawCode) && rawCode >= 400 && rawCode <= 599) {
    return { status: rawCode, waitingInLine: false, skipRetry: rawCode === 403 };
  }
  if (errType === "OverLimitRequestBody") {
    return { status: 400, waitingInLine: false, skipRetry: true };
  }
  return { status: 0, waitingInLine: false, skipRetry: false };
}

async function unwrapHttp200JsonRefusal(res) {
  if (!res.ok) return { refused: false, waitingInLine: false, skipRetry: false, response: res };
  if (!/application\/json/i.test(res.headers.get("content-type") ?? "")) {
    return { refused: false, waitingInLine: false, skipRetry: false, response: res };
  }
  let text;
  try {
    text = await res.text();
  } catch {
    return { refused: false, waitingInLine: false, skipRetry: false, response: res };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const { status, waitingInLine, skipRetry } = resolveRefusalStatus(parsed, res.status);
  if (status) {
    return {
      refused: true,
      waitingInLine,
      skipRetry,
      response: new Response(text, {
        status,
        statusText: "",
        headers: {
          "content-type": "application/json",
          "X-Magpie-Sign-In": "kept",
        },
      }),
    };
  }
  return {
    refused: false,
    waitingInLine: false,
    skipRetry: false,
    response: new Response(text, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    }),
  };
}

const PROBE_MAX_BYTES = 64 * 1024;
const PROBE_WAIT_MS = 10_000;
const SSE_FRAME_END = /\r?\n\r?\n|\r\r/;

function parseSseRefusalFrame(frame) {
  const lines = frame.split(/\r\n|\n|\r/);
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]" || payload[0] !== "{") continue;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    if (Array.isArray(parsed?.choices) || typeof parsed?.id === "string") {
      return { kind: "answer" };
    }
    const { status, waitingInLine, skipRetry } = resolveRefusalStatus(parsed, 200);
    if (status) {
      return {
        kind: "refusal",
        waitingInLine,
        skipRetry,
        response: new Response(JSON.stringify(parsed), {
          status,
          statusText: "",
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "kept",
          },
        }),
      };
    }
  }
  return null;
}

async function unwrapHttp200StreamRefusal(res, onTouch) {
  if (!res.ok || !res.body) {
    return { refused: false, waitingInLine: false, skipRetry: false, response: res };
  }
  if (!/text\/event-stream/i.test(res.headers.get("content-type") ?? "")) {
    return { refused: false, waitingInLine: false, skipRetry: false, response: res };
  }
  const [copy, rest] = res.body.tee();
  const passThrough = () => ({
    refused: false,
    waitingInLine: false,
    skipRetry: false,
    response: new Response(rest, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    }),
  });
  const reader = copy.getReader();
  const decoder = new TextDecoder();
  let timer;
  const stopProbe = () => {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  };
  let scanned = "";
  try {
    for (;;) {
      const step = await Promise.race([
        reader.read(),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timeout: true }), PROBE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (step.timeout || step.done) {
        stopProbe();
        return passThrough();
      }
      onTouch?.();
      scanned += decoder.decode(step.value, { stream: true });
      for (;;) {
        const end = SSE_FRAME_END.exec(scanned);
        if (!end) break;
        const frame = scanned.slice(0, end.index);
        scanned = scanned.slice(end.index + end[0].length);
        const inspected = parseSseRefusalFrame(frame);
        if (inspected?.kind === "refusal") {
          stopProbe();
          rest.cancel().catch(() => {});
          return {
            refused: true,
            waitingInLine: inspected.waitingInLine,
            skipRetry: inspected.skipRetry,
            response: inspected.response,
          };
        }
        if (inspected?.kind === "answer") {
          stopProbe();
          return passThrough();
        }
      }
      if (scanned.length > PROBE_MAX_BYTES) {
        stopProbe();
        return passThrough();
      }
    }
  } catch {
    stopProbe();
    return passThrough();
  }
}

async function normalizeErrorResponse(res, upstreamModel, modelInfo) {
  if (res.status !== 400 && res.status !== 403 && res.status !== 406 && res.status !== 413) {
    return { response: res, skipRetry: false };
  }
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("json")) return { response: res, skipRetry: false };

  let text;
  try {
    text = await res.clone().text();
  } catch {
    return { response: res, skipRetry: false };
  }

  if (res.status === 403 || res.status === 406) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {}
    const { status, waitingInLine, skipRetry } = resolveRefusalStatus(parsed, res.status);
    if (res.status === 406 && !waitingInLine) return { response: res, skipRetry: false };
    if (res.status === 403 && !status) return { response: res, skipRetry: false };
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json");
    headers.set("X-Magpie-Sign-In", "kept");
    return {
      response: new Response(text, {
        status: status || res.status,
        statusText: "",
        headers,
      }),
      skipRetry,
    };
  }

  const overflow = rewriteContextOverflowBody(text);
  const hint = describeUpstreamLimitError(res.status, text, upstreamModel, modelInfo);
  if (!overflow && !hint) return { response: res, skipRetry: false };

  const body = overflow
    ? hint
      ? appendLimitHint(overflow, hint)
      : overflow
    : appendLimitHint(text, hint);

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  return {
    response: new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    }),
    skipRetry: false,
  };
}

// --- Plugin factory ----------------------------------------------------------

export function createPlugin({
  fetchImpl = globalThis.fetch,
  listen = listenLoopback,
  timezone = localTimezone,
  now = () => Date.now(),
  loginWaitMs = LOGIN_WAIT_MS,
  idleTimeoutMs = UPSTREAM_IDLE_TIMEOUT_MS,
  retryDelayMs = QUEUE_RETRY_DELAY_MS,
  projectSeed = process.cwd(),
  readLocalJwt = readLocalDevEcoJwt,
  client = null,
  options = {},
} = {}) {
  // Per-session Chat-Id map (capped at 500 to avoid unbounded growth)
  const chatIds = new Map();
  // Per-JWT renewed access tokens (supports multi-account without cross-talk)
  const renewed = new Map();
  // In-flight single-flight refresh promises keyed by JWT
  const refreshing = new Map();
  // Per-account parsed model catalog keyed by JWT (or "default")
  const catalogs = new Map();

  const defaultProject = defaultProjectId(projectSeed);
  const improvementFor = (auth) => {
    if (typeof options?.toolImprovement === "boolean") {
      return options.toolImprovement;
    }
    const uid =
      auth?.uid ||
      auth?.metadata?.userId ||
      (auth?.refresh ? decodeJwt(auth.refresh).userId : "");
    return readLocalImprovementEnabled({ userId: uid ? String(uid) : "" });
  };

  const accountKey = (auth) => auth?.refresh || auth?.accountId || "default";

  const renew = async (jwt) => {
    const existing = refreshing.get(jwt);
    if (existing) return existing;

    const p = (async () => {
      const claims = decodeJwt(jwt);
      if (claims.exp && now() >= claims.exp * 1000) {
        throw expiredError("华为账号 JWT 已过期，请重新登录");
      }
      const { access } = await checkJwt(fetchImpl, jwt, true);
      const next = { access, expires: now() + ACCESS_MS };
      renewed.set(jwt, next);
      return next;
    })().finally(() => {
      refreshing.delete(jwt);
    });

    refreshing.set(jwt, p);
    return p;
  };

  const persistRenewed = async (auth, next) => {
    if (!client?.auth?.set || !auth) return;
    try {
      await client.auth.set({
        path: { id: PROVIDER },
        body: { ...auth, access: next.access, expires: next.expires },
      });
    } catch {}
  };

  const accessOf = async (auth, forceRefresh = false) => {
    if (auth?.type !== "oauth" || !auth.refresh) return "";
    if (!forceRefresh) {
      const cached = renewed.get(auth.refresh);
      const best = cached && cached.expires > (auth.expires ?? 0) ? cached : auth;
      if (best.access && (best.expires ?? 0) - now() > 30_000) {
        return best.access;
      }
    }
    const next = await renew(auth.refresh);
    await persistRenewed(auth, next);
    return next.access;
  };

  const exitQueue = (access, model, sessionId, chatId, taskId) => {
    let url = `${ENDPOINTS.studio}/sse/codeGenie/exitSessionQueue`;
    try {
      url += `?modelId=${encodeURIComponent(model)}`;
    } catch {}

    const attempt = (retriesLeft) =>
      fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Session-Id": sessionId,
          "x-deveco-session": sessionId,
          "x-deveco-task": taskId,
          "Chat-Id": chatId,
          authorization: `Bearer ${access}`,
        },
        signal: AbortSignal.timeout(5000),
      })
        .then((r) => {
          if (!r.ok && retriesLeft > 0) {
            return new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
              attempt(retriesLeft - 1),
            );
          }
        })
        .catch(() => {
          if (retriesLeft > 0) {
            return new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
              attempt(retriesLeft - 1),
            );
          }
        });

    return attempt(1);
  };

  const chat = async (getAuth, input, init) => {
    if (europeanTimezone(timezone())) {
      return new Response(
        JSON.stringify({ error: { message: MAINLAND_ONLY, type: "invalid_request_error" } }),
        {
          status: 451,
          statusText: "Unavailable For Legal Reasons",
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "kept",
          },
        },
      );
    }

    const auth = await getAuth();
    let access;
    try {
      access = await accessOf(auth);
    } catch (err) {
      const expired = err?.signIn === "expired";
      return new Response(
        JSON.stringify({ error: { message: err?.message ?? String(err), type: "auth_error" } }),
        {
          status: expired ? 401 : 502,
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": expired ? "expired" : "kept",
          },
        },
      );
    }
    if (!access) {
      return new Response(
        JSON.stringify({ error: { message: "请先登录华为 DevEco 账号。", type: "auth_error" } }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "expired",
          },
        },
      );
    }

    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const incomingHeaders = new Headers(init?.headers ?? {});

    // Extract session/project metadata before discarding client headers
    const rawExplicitSession =
      incomingHeaders.get("x-deveco-session") ||
      incomingHeaders.get("x-magpie-session") ||
      incomingHeaders.get("x-session-affinity") ||
      incomingHeaders.get("x-session-id");

    let body = init?.body;
    let parsedBody = null;
    let upstreamModel = "";
    let isStream = true;
    const isChatCompletions = /\/chat\/completions\/?$/.test(url.pathname);

    if (typeof body === "string" && isChatCompletions) {
      try {
        parsedBody = JSON.parse(body);
        isStream = parsedBody.stream === true;
        const requestedModel = typeof parsedBody.model === "string" ? parsedBody.model : "";
        const acctCatalog = catalogs.get(accountKey(auth));
        const modelInfo =
          acctCatalog?.allModels?.[requestedModel] ??
          acctCatalog?.models?.[requestedModel] ??
          DEFAULT_MODELS[requestedModel];
        const visionFallback =
          options?.visionFallbackModel ||
          acctCatalog?.visionModel ||
          DEFAULT_VISION_FALLBACK_MODEL;

        const normalized = normalizeChatRequest(parsedBody, modelInfo, visionFallback);
        upstreamModel = normalized.upstreamModel || requestedModel;
        if (normalized.changed) {
          body = serializeNormalizedRequest(body, parsedBody, normalized);
        }
        if (!isStream) {
          url.pathname = url.pathname
            .replace(/\/$/, "")
            .replace(/\/chat\/completions$/, "/no-stream/chat/completions");
        }
      } catch {
        // Keep raw body when unparseable
      }
    }

    const convKey =
      (rawExplicitSession && normalizeAffinityId(rawExplicitSession)) ||
      conversationKey(parsedBody);
    const sessionId = upstreamSessionId(convKey);

    let chatId = chatIds.get(convKey);
    if (!chatId) {
      if (chatIds.size >= 500) {
        chatIds.delete(chatIds.keys().next().value);
      }
      chatId = hex();
      chatIds.set(convKey, chatId);
    }

    const incomingTask = incomingHeaders.get("x-deveco-task");
    const taskId =
      (incomingTask && normalizeAffinityId(incomingTask)) ||
      taskOf(sessionId, parsedBody?.messages);
    const incomingProject = incomingHeaders.get("x-deveco-project");
    const incomingParent = incomingHeaders.get("x-deveco-parent-session");

    // Build clean allowlisted DevEco headers matching DevEco Code 0.3.1: avoids forwarding
    // client Accept (e.g. `Accept: application/json` triggering 406 on SSE) and SDK fingerprints.
    const headers = new Headers();
    headers.set("authorization", `Bearer ${access}`);
    headers.set("content-type", "application/json");
    headers.set("accept", isStream ? "text/event-stream, */*" : "application/json, */*");
    headers.set("lang", "en");
    headers.set("Chat-Id", chatId);
    headers.set("Session-Id", sessionId);
    headers.set("x-deveco-session", sessionId);
    headers.set("x-deveco-task", taskId);
    headers.set("x-deveco-client", `deveco-code@${CLIENT_VERSION}`);
    headers.set("x-deveco-project", incomingProject || defaultProject);
    if (incomingParent) {
      headers.set("x-deveco-parent-session", normalizeAffinityId(incomingParent));
    }
    headers.set("User-Agent", `deveco/${CLIENT_VERSION}`);
    headers.set("X-DevEco-Improvement-Enabled", String(improvementFor(auth)));

    const acctCatalog = catalogs.get(accountKey(auth));
    const modelInfo =
      acctCatalog?.allModels?.[upstreamModel] ??
      acctCatalog?.models?.[upstreamModel] ??
      DEFAULT_MODELS[upstreamModel];

    const budget = createIdleBudget(idleTimeoutMs, init?.signal);

    const runAttempt = async () => {
      let res = await fetchImpl(url, { ...init, headers, body, signal: budget.signal });
      budget.touch();

      // Single transparent 401 refresh + retry
      if (res.status === 401 && auth?.refresh) {
        try {
          const refreshedAccess = await accessOf(auth, true);
          if (refreshedAccess) {
            access = refreshedAccess;
            headers.set("authorization", `Bearer ${access}`);
            budget.touch();
            res = await fetchImpl(url, { ...init, headers, body, signal: budget.signal });
            budget.touch();
          }
        } catch (err) {
          if (err?.signIn === "expired") {
            return {
              refused: true,
              response: new Response(
                JSON.stringify({ error: { message: err.message, type: "auth_error" } }),
                {
                  status: 401,
                  headers: {
                    "content-type": "application/json",
                    "X-Magpie-Sign-In": "expired",
                  },
                },
              ),
            };
          }
        }
      }

      if (upstreamModel) {
        const jsonCheck = await unwrapHttp200JsonRefusal(res);
        res = jsonCheck.response;
        if (jsonCheck.refused) {
          return {
            refused: true,
            waitingInLine: jsonCheck.waitingInLine,
            skipRetry: jsonCheck.skipRetry,
            response: res,
          };
        }

        const streamCheck = await unwrapHttp200StreamRefusal(res, budget.touch);
        res = streamCheck.response;
        if (streamCheck.refused) {
          return {
            refused: true,
            waitingInLine: streamCheck.waitingInLine,
            skipRetry: streamCheck.skipRetry,
            response: res,
          };
        }
      }

      return { refused: false, waitingInLine: false, skipRetry: false, response: res };
    };

    try {
      let attempt = await runAttempt();
      let normalizedErr = await normalizeErrorResponse(attempt.response, upstreamModel, modelInfo);
      let finalRes = normalizedErr.response;
      const isDirectWaiting = finalRes.status === 429 && attempt.response.status === 406;
      const skipRetry =
        attempt.waitingInLine || attempt.skipRetry || normalizedErr.skipRetry || isDirectWaiting;

      if (
        !skipRetry &&
        (finalRes.status === 429 || finalRes.status === 503) &&
        !init?.signal?.aborted
      ) {
        if (upstreamModel) void exitQueue(access, upstreamModel, sessionId, chatId, taskId);
        await sleepAbortable(retryDelayMs, init?.signal);
        budget.touch();
        attempt = await runAttempt();
        normalizedErr = await normalizeErrorResponse(attempt.response, upstreamModel, modelInfo);
        finalRes = normalizedErr.response;
      }

      if (!upstreamModel) {
        budget.done();
        return finalRes;
      }

      if (!attempt.refused && isStream && finalRes.body && finalRes.ok) {
        return wrapStreamingResponse(
          finalRes,
          () => {
            budget.done();
            void exitQueue(access, upstreamModel, sessionId, chatId, taskId);
          },
          budget.touch,
        );
      }

      budget.done();
      void exitQueue(access, upstreamModel, sessionId, chatId, taskId);
      return finalRes;
    } catch (err) {
      budget.done();
      if (upstreamModel) void exitQueue(access, upstreamModel, sessionId, chatId, taskId);
      if (budget.isTimedOut()) {
        return new Response(
          JSON.stringify({ error: { message: err?.message ?? "DevEco 上游空闲超时", type: "timeout_error" } }),
          {
            status: 504,
            headers: {
              "content-type": "application/json",
              "X-Magpie-Sign-In": "kept",
            },
          },
        );
      }
      throw err;
    }
  };

  const usageOf = async (access) => {
    const post = (path, extra = {}) =>
      fetchImpl(`${ENDPOINTS.studio}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${access}`, lang: "en", ...extra },
        signal: AbortSignal.timeout(15_000),
      });

    const res = await post("/codeGenie/credit/query", {
      "Content-Type": "application/json;charset=UTF-8",
    });
    let body;
    try {
      body = await res.json();
    } catch {}

    if (
      body?.code === 401 ||
      body?.errorCode === 4016 ||
      body?.errorCode === 5002
    ) {
      throw expiredError("DevEco Code 登录已过期，请重新登录");
    }

    const notBuilt =
      res.status === 404 ||
      res.status === 501 ||
      (res.status === 401 && body?.code === 124002);
    const disabled = res.status === 200 && body?.code === 409;

    if (!notBuilt && !disabled) {
      if (res.status !== 200 || body?.code !== 200) {
        throw new Error(body?.message || `DevEco 积分查询返回 HTTP ${res.status}`);
      }
      const num = (v) => (v === "" || v == null ? NaN : Number(v));
      const balance = num(body.data?.availableCredit);
      if (!Number.isFinite(balance)) {
        throw new Error("DevEco 未返回积分余额");
      }
      const used = num(body.data?.totalUsedCredit);
      const total = num(body.data?.totalGrantedCredit);
      const safeBalance = Math.max(0, balance);
      return {
        windows: [
          {
            name: "积分余额",
            balance: safeBalance,
            unit: "积分",
            ...(Number.isFinite(used) && Number.isFinite(total) && total > 0
              ? { display: `已用 ${used} / ${total} · 剩余 ${safeBalance}` }
              : {}),
          },
        ],
      };
    }

    // Fallback: hourly/weekly/monthly token quota windows when credits aren't enabled
    const q = await post("/sse/codeGenie/queryUsageQuota", {
      "Content-Type": "application/json",
      "Chat-Id": hex(),
    });
    let quota;
    try {
      quota = await q.json();
    } catch {}
    if (!q.ok) {
      if (q.status === 401) throw expiredError("DevEco Code 登录已过期，请重新登录");
      throw new Error(`DevEco 额度查询返回 HTTP ${q.status}`);
    }

    const windows = [];
    for (const [key, name, span] of [
      ["userHourly", "每小时额度", 3600],
      ["userWeekly", "每周额度", 7 * 86400],
      ["userMonthly", "每月额度", 30 * 86400],
    ]) {
      const w = quota?.data?.[key];
      if (!w?.enabled) continue;
      const u = Object.values(w.usage ?? {})[0];
      if (!u || !(Number(u.total) > 0)) continue;
      const at = Date.parse(w.nextResetTime ?? "");
      windows.push({
        name,
        used: Math.min(100, (Number(u.used) / Number(u.total)) * 100),
        amount: Number(u.used),
        limit: Number(u.total),
        span,
        ...(Number.isFinite(at) ? { resetsAt: new Date(at).toISOString() } : {}),
      });
    }
    if (!windows.length) throw new Error("DevEco 未返回任何可用额度窗口");
    return { windows };
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "华为 DevEco Code",
        npm: NPM,
        api: maasBase(),
        models: { ...DEFAULT_MODELS },
      };
    },

    "chat.headers": async (hookInput, output) => {
      if (hookInput?.model?.providerID === PROVIDER && hookInput?.sessionID) {
        output.headers["x-deveco-session"] = hookInput.sessionID;
      }
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "oauth" || !auth.refresh) return provider.models;
        const access = await accessOf(auth);
        let res;
        try {
          res = await fetchImpl(
            `${ENDPOINTS.studio}/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.${CLIENT_VERSION}`,
            {
              headers: {
                Authorization: `Bearer ${access}`,
                "Content-Type": "application/json",
              },
              signal: AbortSignal.timeout(15_000),
            },
          );
        } catch {
          return provider.models;
        }

        if (res.status === 401) {
          throw expiredError(`华为账号登录已失效（HTTP ${res.status}），请重新登录`);
        }
        if (res.status === 403) {
          const text = await res.text().catch(() => "");
          if (
            ACCOUNT_BANNED_RE.test(text) ||
            USER_RATE_LIMIT_RE.test(text) ||
            BUSY_OVERLOAD_RE.test(text)
          ) {
            return provider.models;
          }
          throw expiredError(`华为账号登录已失效（HTTP ${res.status}），请重新登录`);
        }
        if (!res.ok) {
          throw new Error(`DevEco 模型列表请求失败（HTTP ${res.status}）`);
        }

        let body;
        try {
          body = await res.json();
        } catch {
          throw new Error("DevEco 模型列表返回了非 JSON 数据");
        }

        const parsed = parseModelConfig(body);
        catalogs.set(accountKey(auth), parsed);
        return Object.keys(parsed.models).length ? parsed.models : provider.models;
      },
    },

    auth: {
      provider: PROVIDER,
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "oauth",
          label: "华为账号浏览器登录",
          async authorize(_inputs, { signal } = {}) {
            const server = await listen();
            const state = hex();
            const port = server.address().port;
            const waiting = waitForCallback(server, {
              state,
              timeoutMs: loginWaitMs,
              signal,
            });
            waiting.catch(() => {});

            return {
              url: `${ENDPOINTS.studio}/console/DevEcoIDE/apply?port=${port}&appid=${APP_ID}&code=${state}`,
              instructions:
                "请在浏览器中使用已完成实名认证的中国大陆华为账号登录，授权后将自动完成接入。",
              method: "auto",
              async callback() {
                try {
                  const tempToken = await waiting;
                  const jwt = await jwtFor(fetchImpl, tempToken);
                  return await signedIn(fetchImpl, jwt, now());
                } catch (err) {
                  return { type: "failed", error: err?.message ?? String(err) };
                } finally {
                  try {
                    server.close();
                  } catch {}
                }
              },
            };
          },
        },
        {
          type: "api",
          label: "导入 JWT Token（无头/手动）",
          prompts: [
            {
              type: "password",
              key: "jwtToken",
              message: "DevEco JWT Token（或 JWT.json 内容）",
              placeholder: "eyJ…",
              validate: (v) => {
                const jwt = extractJwtInput(v);
                return jwt.split(".").length === 3
                  ? undefined
                  : "请填写有效的 JWT Token（三段以 . 分隔，或包含 jwtToken 的 JSON）";
              },
            },
          ],
          async authorize(inputs) {
            try {
              const jwt = extractJwtInput(inputs?.jwtToken);
              if (jwt.split(".").length !== 3) {
                return { type: "failed", error: "无效的 JWT Token 格式" };
              }
              return await signedIn(fetchImpl, jwt, now());
            } catch (err) {
              return { type: "failed", error: err?.message ?? String(err) };
            }
          },
        },
        {
          type: "oauth",
          label: "读取本机 DevEco Code 登录态",
          async authorize() {
            return {
              url: "",
              instructions: "正在读取本机已登录的 DevEco Code / opencode-deveco 凭据…",
              method: "auto",
              async callback() {
                try {
                  const found = await readLocalJwt();
                  if (!found?.jwt) {
                    return {
                      type: "failed",
                      error:
                        "未在本机找到 DevEco Code 或 opencode-deveco 的已登录凭据，请使用浏览器登录或手动导入 JWT。",
                    };
                  }
                  return await signedIn(fetchImpl, found.jwt, now());
                } catch (err) {
                  return { type: "failed", error: err?.message ?? String(err) };
                }
              },
            };
          },
        },
      ],

      async refresh(stored) {
        if (stored?.type !== "oauth" || !stored.refresh) return undefined;
        const next = await renew(stored.refresh);
        return {
          access: next.access,
          refresh: stored.refresh,
          expires: next.expires,
        };
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "oauth" || !auth.refresh) return {};
        return {
          baseURL: maasBase(),
          apiKey: "deveco-oauth",
          fetch: (input, init) => chat(getAuth, input, init),
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "oauth" || !auth.refresh) {
          return { windows: [], error: "请先登录华为 DevEco 账号" };
        }
        try {
          const access = await accessOf(auth);
          const value = await usageOf(access);
          return {
            ...value,
            ...(auth.username ? { user: auth.username } : {}),
          };
        } catch (err) {
          return {
            error: err?.message ?? String(err),
            windows: [],
            signIn: err?.signIn === "expired" ? "expired" : "kept",
          };
        }
      },
    },
  };
}

export const DevEcoAuthPlugin = async (input, options) =>
  createPlugin({
    projectSeed: input?.worktree || input?.directory || process.cwd(),
    client: input?.client ?? null,
    options: options ?? input?.magpie?.options ?? {},
  });

export const _internal = {
  createPlugin,
  ENDPOINTS,
  PORTS,
  CLIENT_VERSION,
  listenLoopback,
  waitForCallback,
  jwtFor,
  checkJwt,
  signedIn,
  readLocalDevEcoJwt,
  readLocalImprovementEnabled,
};
