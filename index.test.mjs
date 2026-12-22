import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevEcoAuthPlugin, _internal } from "./index.mjs";
import {
  DEFAULT_VISION_FALLBACK_MODEL,
  decodeJwt,
  europeanTimezone,
  normalizeChatRequest,
  parseModelConfig,
  patchTopLevelJson,
  rewriteContextOverflowBody,
  rewriteContextOverflowSseLine,
  serializeNormalizedRequest,
  taskOf,
} from "./normalize.mjs";

const { createPlugin, ENDPOINTS, listenLoopback, readLocalDevEcoJwt, readLocalImprovementEnabled } = _internal;
const STUDIO = ENDPOINTS.studio;
const MAAS = `${STUDIO}/sse/codeGenie/maas/v2`;

const b64url = (obj) =>
  Buffer.from(JSON.stringify(obj))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const makeJwt = (claims = {}) =>
  `${b64url({ alg: "HS256" })}.${b64url({
    userId: "1234567",
    userName: "alice",
    exp: 1999999999,
    ...claims,
  })}.sig`;

const JWT = makeJwt();

const jsonRes = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const MODEL_CONFIG = {
  code: 200,
  body: {
    inner_models: [
      {
        protocol: "openai",
        group_name: "GLM",
        group_name_cn: "智谱 GLM",
        model_configs: [
          {
            id: 1,
            model_id: "GLM-5.3",
            thinking_mode: "on",
            input_modalities: ["text"],
            context_window: 170000,
            output: "32000",
            tool_call_mode: "tool_calls",
            reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
          },
          {
            id: 2,
            model_id: "Qwen3_5_397B_A17B_w8a8_single",
            thinking_mode: "off",
            input_modalities: ["text", "image"],
            context_window: 32768,
            output: 8192,
            tool_call_mode: "none",
          },
        ],
        task_default_model_map: {
          small_model: "GLM-5.3",
          ui_verification: "Qwen3_5_397B_A17B_w8a8_single",
          blacklist: "Qwen3_5_397B_A17B_w8a8_single",
        },
      },
      {
        protocol: "openai",
        group_name: "DeepSeek",
        group_name_cn: "深度求索",
        model_configs: [
          {
            id: 3,
            model_id: "DeepSeek-V4.1-Flash-1017",
            thinking_mode: "on",
            input_modalities: ["text", "image", "video"],
            context_window: 1048576,
            output: 131072,
            tool_call_mode: "tool_calls",
            reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
          },
        ],
      },
    ],
  },
};

function fakeStudio(over = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers ?? {});
    calls.push({ url, init, headers });
    const route = `${init.method ?? "GET"} ${url.pathname}`;
    if (over[route]) return over[route]({ url, init, headers, calls });
    switch (route) {
      case "GET /authrouter/auth/api/temptoken/check":
        return new Response(JWT, { status: 200 });
      case "GET /authrouter/auth/api/jwToken/check":
        return jsonRes(200, {
          status: true,
          userInfo: {
            accessToken: headers.get("refresh") === "true" ? "at-2" : "at-1",
            refreshToken: "rt",
            nationalCode: "cn ",
            realName: true,
          },
        });
      case "GET /codeGenie/modelConfig":
        return jsonRes(200, MODEL_CONFIG);
      default:
        return jsonRes(200, { choices: [] });
    }
  };
  return { calls, fetchImpl };
}

const makePlugin = (studio, extra = {}) =>
  createPlugin({
    fetchImpl: studio.fetchImpl,
    listen: () => listenLoopback([0]),
    timezone: () => "Asia/Shanghai",
    ...extra,
  });

describe("config & exports", () => {
  test("declares deveco provider with defaults and preserves user overrides", async () => {
    const p = await DevEcoAuthPlugin();
    const cfg = {};
    await p.config(cfg);
    assert.equal(cfg.provider.deveco.npm, "@ai-sdk/openai-compatible");
    assert.equal(cfg.provider.deveco.api, MAAS);
    assert.ok(cfg.provider.deveco.models["GLM-5.3"]);
    assert.equal(p.auth.provider, "deveco");
    assert.equal(p.provider.id, "deveco");

    const custom = { provider: { deveco: { name: "My DevEco" } } };
    await p.config(custom);
    assert.deepEqual(custom.provider.deveco, { name: "My DevEco" });
  });

  test("chat.headers propagates sessionID for deveco provider only", async () => {
    const p = await DevEcoAuthPlugin();
    const out1 = { headers: {} };
    await p["chat.headers"]({ model: { providerID: "deveco" }, sessionID: "ses-abc" }, out1);
    assert.equal(out1.headers["x-deveco-session"], "ses-abc");

    const out2 = { headers: {} };
    await p["chat.headers"]({ model: { providerID: "other" }, sessionID: "ses-abc" }, out2);
    assert.equal(out2.headers["x-deveco-session"], undefined);
  });
});

describe("sign-in & refresh", () => {
  test("oauth loopback handles wrong state, form POST callback, and exchanges tokens", async () => {
    const studio = fakeStudio();
    const p = makePlugin(studio, { now: () => 1_000 });
    const flow = await p.auth.methods[0].authorize({}, {});
    const authUrl = new URL(flow.url);
    assert.equal(authUrl.origin + authUrl.pathname, `${STUDIO}/console/DevEcoIDE/apply`);
    const state = authUrl.searchParams.get("code");
    const port = authUrl.searchParams.get("port");

    const pending = flow.callback();
    const cbUrl = `http://127.0.0.1:${port}/callback`;

    const wrong = await fetch(`${cbUrl}?code=wrong&tempToken=x&siteId=1`, { redirect: "manual" });
    assert.equal(wrong.status, 400);

    const ok = await fetch(cbUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: state, tempToken: "tt-1&extra=1", siteId: "1" }),
    });
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get("location"), `${STUDIO}/console/DevEcoCode/loginSuccess`);

    const result = await pending;
    assert.equal(result.type, "success");
    assert.equal(result.access, "at-1");
    assert.equal(result.refresh, JWT);
    assert.equal(result.accountId, "alice");
    assert.equal(result.uid, "1234567");
    assert.equal(result.expires, 1_000 + 30 * 60 * 1000);
  });

  test("rejects non-CN or unverified accounts cleanly", async () => {
    const nonCn = fakeStudio({
      "GET /authrouter/auth/api/jwToken/check": () =>
        jsonRes(200, {
          status: true,
          userInfo: { accessToken: "at", nationalCode: "SG", realName: true },
        }),
    });
    const p1 = makePlugin(nonCn);
    const r1 = await p1.auth.methods[1].authorize({ jwtToken: JWT });
    assert.equal(r1.type, "failed");
    assert.match(r1.error, /中国大陆/);

    const unverified = fakeStudio({
      "GET /authrouter/auth/api/jwToken/check": () =>
        jsonRes(200, {
          status: true,
          userInfo: { accessToken: "at", nationalCode: "CN", realName: false },
        }),
      "GET /codeGenie/modelConfig": () => jsonRes(403, { code: 403, message: "not verified" }),
    });
    const p2 = makePlugin(unverified);
    const r2 = await p2.auth.methods[1].authorize({ jwtToken: JSON.stringify({ jwt: JWT }) });
    assert.equal(r2.type, "failed");
    assert.match(r2.error, /实名认证/);

    // Stale realName: false on initial check succeeds when refresh=true or modelConfig probe passes
    const staleVerified = fakeStudio({
      "GET /authrouter/auth/api/jwToken/check": ({ headers }) =>
        jsonRes(200, {
          status: true,
          userInfo: {
            accessToken: headers.get("refresh") === "true" ? "at-fresh" : "at-stale",
            nationalCode: "CN",
            realName: headers.get("refresh") === "true",
          },
        }),
    });
    const r3 = await makePlugin(staleVerified).auth.methods[1].authorize({ jwtToken: JWT });
    assert.equal(r3.type, "success");
    assert.equal(r3.access, "at-fresh");

    const omittedRealName = fakeStudio({
      "GET /authrouter/auth/api/jwToken/check": () =>
        jsonRes(200, {
          status: true,
          userInfo: { accessToken: "at-ok", nationalCode: "CN" },
        }),
    });
    const r4 = await makePlugin(omittedRealName).auth.methods[1].authorize({ jwtToken: JWT });
    assert.equal(r4.type, "success");
    assert.equal(r4.access, "at-ok");

    const modelProbeOk = fakeStudio({
      "GET /authrouter/auth/api/jwToken/check": () =>
        jsonRes(200, {
          status: true,
          userInfo: { accessToken: "at-probe", nationalCode: "CN", realName: false },
        }),
    });
    const r5 = await makePlugin(modelProbeOk).auth.methods[1].authorize({ jwtToken: JWT });
    assert.equal(r5.type, "success");
    assert.equal(r5.access, "at-probe");
  });

  test("refresh renews access token and keeps JWT; rejects expired JWT", async () => {
    const studio = fakeStudio();
    const p = makePlugin(studio, { now: () => 50_000 });
    const renewed = await p.auth.refresh({ type: "oauth", access: "at-1", refresh: JWT, expires: 1000 });
    assert.equal(renewed.access, "at-2");
    assert.equal(renewed.refresh, JWT);
    assert.equal(renewed.expires, 50_000 + 30 * 60 * 1000);

    const expiredJwt = makeJwt({ exp: 1 });
    await assert.rejects(
      () => p.auth.refresh({ type: "oauth", access: "at-1", refresh: expiredJwt, expires: 1000 }),
      (err) => err.signIn === "expired",
    );
  });

  test("imports local DevEco CLI encrypted credentials and plaintext opencode-deveco fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deveco-local-"));
    try {
      const gcmEncrypt = (key, plaintext) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return {
          iv: iv.toString("base64"),
          authTag: cipher.getAuthTag().toString("base64"),
          data: ct.toString("base64"),
        };
      };

      // Case 1: Encrypted DevEco CLI store (~/.config/deveco)
      const devecoDir = join(dir, ".config", "deveco");
      await mkdir(join(devecoDir, "keys"), { recursive: true });
      const kek = randomBytes(32);
      const dek = randomBytes(32);
      await writeFile(join(devecoDir, "keys", "k1.bin"), kek);
      const dekEnc = gcmEncrypt(kek, Buffer.from(dek.toString("base64")));
      await writeFile(
        join(devecoDir, "token.dek"),
        JSON.stringify({ kekId: "k1", encryptedDek: dekEnc.data, iv: dekEnc.iv, authTag: dekEnc.authTag }),
      );
      const tokEnc = gcmEncrypt(dek, Buffer.from(JWT, "utf8"));
      await writeFile(
        join(devecoDir, "token.enc"),
        JSON.stringify({ ciphertext: tokEnc.data, iv: tokEnc.iv, authTag: tokEnc.authTag }),
      );

      const found1 = await readLocalDevEcoJwt({ env: {}, home: dir });
      assert.equal(found1.jwt, JWT);

      const p1 = makePlugin(fakeStudio(), { readLocalJwt: () => readLocalDevEcoJwt({ env: {}, home: dir }) });
      const flow1 = await p1.auth.methods[2].authorize();
      const res1 = await flow1.callback();
      assert.equal(res1.type, "success");
      assert.equal(res1.refresh, JWT);

      // Case 2: Fallback plaintext opencode-deveco/token.json
      const dir2 = await mkdtemp(join(tmpdir(), "deveco-plain-"));
      try {
        const ocDir = join(dir2, ".config", "opencode", "opencode-deveco");
        await mkdir(ocDir, { recursive: true });
        await writeFile(join(ocDir, "token.json"), JSON.stringify({ jwtToken: JWT }));
        const found2 = await readLocalDevEcoJwt({ env: {}, home: dir2 });
        assert.equal(found2.jwt, JWT);
      } finally {
        await rm(dir2, { recursive: true, force: true });
      }

      // Case 3: Missing credentials reports clear message
      const pMissing = makePlugin(fakeStudio(), { readLocalJwt: async () => null });
      const flowMissing = await pMissing.auth.methods[2].authorize();
      const resMissing = await flowMissing.callback();
      assert.equal(resMissing.type, "failed");
      assert.match(resMissing.error, /未在本机找到/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("models & normalization", () => {
  test("parses modelConfig, excludes blacklist, preserves variants and vision fallback", () => {
    const parsed = parseModelConfig(MODEL_CONFIG);
    assert.ok(parsed.models["GLM-5.3"]);
    assert.ok(parsed.models["DeepSeek-V4.1-Flash-1017"]);
    assert.equal(parsed.models["Qwen3_5_397B_A17B_w8a8_single"], undefined);
    assert.equal(parsed.visionModel, "Qwen3_5_397B_A17B_w8a8_single");
    assert.deepEqual(Object.keys(parsed.models["GLM-5.3"].variants), ["low", "high", "max"]);
  });

  test("normalizes developer role, max_completion_tokens, tool_choice, reasoning, and </think>", () => {
    const modelInfo = parseModelConfig(MODEL_CONFIG).models["GLM-5.3"];
    const out = normalizeChatRequest(
      {
        model: "GLM-5.3",
        max_completion_tokens: 99999,
        reasoning_effort: "medium",
        tool_choice: { type: "function", function: { name: "read_file" } },
        tools: [
          { type: "function", function: { name: "read_file" } },
          { type: "function", function: { name: "bash" } },
        ],
        messages: [
          { role: "developer", content: "sys" },
          { role: "assistant", content: "hmm</think>final answer" },
          { role: "user", content: "hi" },
        ],
      },
      modelInfo,
      DEFAULT_VISION_FALLBACK_MODEL,
    );

    assert.equal(out.body.messages[0].role, "system");
    assert.equal(out.body.messages[1].content, "final answer");
    assert.equal(out.body.max_completion_tokens, undefined);
    assert.equal(out.body.max_tokens, 32000);
    assert.equal(out.body.reasoning_effort, "high"); // medium snaps to high when [low, high, max]
    assert.deepEqual(out.body.thinking, { type: "enabled" });
    assert.deepEqual(out.body.chat_template_kwargs, { enable_thinking: true });
    assert.equal(out.body.tool_choice, "required");
    assert.equal(out.body.tools.length, 1);
    assert.equal(out.body.tools[0].function.name, "read_file");

    const dsInfo = parseModelConfig(MODEL_CONFIG).models["DeepSeek-V4.1-Flash-1017"];
    const dsClean = normalizeChatRequest(
      {
        model: "DeepSeek-V4.1-Flash-1017",
        thinking: { type: "enabled" },
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hi" }],
      },
      dsInfo,
      DEFAULT_VISION_FALLBACK_MODEL,
    );
    assert.equal(dsClean.changed, false);
    assert.equal(dsClean.body.chat_template_kwargs, undefined);

    const stripped = normalizeChatRequest(
      {
        model: "DeepSeek-V4.1-Flash-1017",
        thinking: { type: "enabled" },
        reasoning_effort: "high",
        store: false,
        service_tier: "priority",
        prompt_cache_key: "k1",
        safety_identifier: "s1",
        metadata: { trace: "1" },
        user: "u1",
        messages: [{ role: "user", content: "hi" }],
      },
      dsInfo,
      DEFAULT_VISION_FALLBACK_MODEL,
    );
    assert.equal(stripped.changed, true);
    for (const k of ["store", "service_tier", "prompt_cache_key", "safety_identifier", "metadata", "user"]) {
      assert.equal(stripped.body[k], undefined);
    }

    // taskOf reuses same task id across tool-call turns, changes on next user message
    const t1 = taskOf("ses_abc", [{ role: "user", content: "fix bug" }]);
    const t2 = taskOf("ses_abc", [
      { role: "user", content: "fix bug" },
      { role: "assistant", content: "" },
      { role: "tool", content: "file content" },
    ]);
    const t3 = taskOf("ses_abc", [
      { role: "user", content: "fix bug" },
      { role: "assistant", content: "done" },
      { role: "user", content: "next question" },
    ]);
    assert.equal(t1, t2);
    assert.notEqual(t1, t3);
    assert.match(t1, /^msg_[0-9a-f]{26}$/);

    // patchTopLevelJson & serializeNormalizedRequest preserve untouched messages bytes verbatim
    const bigRaw = '{"store":true,"model":"GLM-5.3","messages":[{"role":"user","content":"quoted \\"store\\":false [1,2]"}],"stream":true}';
    const bigParsed = JSON.parse(bigRaw);
    const bigNorm = normalizeChatRequest(bigParsed, modelInfo, DEFAULT_VISION_FALLBACK_MODEL);
    assert.equal(bigNorm.canPatchTopLevel, true);
    const patchedStr = serializeNormalizedRequest(bigRaw, bigParsed, bigNorm);
    const reparsed = JSON.parse(patchedStr);
    assert.equal(reparsed.store, undefined);
    assert.deepEqual(reparsed.chat_template_kwargs, { enable_thinking: true });
    assert.deepEqual(reparsed.messages, bigParsed.messages);
  });

  test("vision routing redirects current-turn image on text-only model and strips old images", () => {
    const modelInfo = parseModelConfig(MODEL_CONFIG).models["GLM-5.3"];
    const curImg = normalizeChatRequest(
      {
        model: "GLM-5.3",
        tools: [{ type: "function", function: { name: "bash" } }],
        tool_choice: "auto",
        messages: [
          { role: "user", content: [{ type: "text", text: "see?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
        ],
      },
      modelInfo,
      DEFAULT_VISION_FALLBACK_MODEL,
    );
    assert.equal(curImg.upstreamModel, DEFAULT_VISION_FALLBACK_MODEL);
    assert.equal(curImg.body.model, DEFAULT_VISION_FALLBACK_MODEL);
    assert.equal(curImg.body.tools, undefined);
    assert.equal(curImg.body.tool_choice, undefined);

    const oldImg = normalizeChatRequest(
      {
        model: "GLM-5.3",
        messages: [
          { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
          { role: "assistant", content: "looked at it" },
          { role: "user", content: "follow-up text" },
        ],
      },
      modelInfo,
      DEFAULT_VISION_FALLBACK_MODEL,
    );
    assert.equal(oldImg.upstreamModel, "GLM-5.3");
    assert.deepEqual(oldImg.body.messages[0].content, [{ type: "text", text: "[图片]" }]);
  });

  test("rewrites OverLimitRequestBody in JSON body and SSE chunks", () => {
    const bodyOut = rewriteContextOverflowBody(
      JSON.stringify({ error: { type: "OverLimitRequestBody", code: "400", message: "当前对话达到上下文容量上限" } }),
    );
    const parsedBody = JSON.parse(bodyOut);
    assert.equal(parsedBody.error.code, "context_length_exceeded");
    assert.equal(parsedBody.error.type, "invalid_request_error");

    const sseLine =
      'data: {"type":"error","error":{"type":"OverLimitRequestBody","code":"400","message":"当前对话达到上下文容量上限"}}';
    const rewrittenLine = rewriteContextOverflowSseLine(sseLine);
    const parsedSse = JSON.parse(rewrittenLine.slice(6));
    assert.equal(parsedSse.error.code, "context_length_exceeded");
  });
});

describe("loader fetch, queue release, 401 retry & timezone", () => {
  const auth = { type: "oauth", access: "at-1", refresh: JWT, expires: 60 * 60 * 1000 };

  test("streams response, pins Chat-Id per session, calls exitSessionQueue on completion, and handles no-stream", async () => {
    const studio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/chat/completions": () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
              c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream", "content-length": "999" } },
        ),
    });
    const p = makePlugin(studio, { now: () => 0 });
    await p.provider.models({ models: {} }, { auth });
    const loaded = await p.auth.loader(async () => auth);

    const res1 = await loaded.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      headers: {
        "x-deveco-session": "ses_1",
        accept: "application/json",
        "x-stainless-os": "macOS",
        "user-agent": "DeepSeek-Harness/1.0",
      },
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res1.headers.get("content-length"), null);
    assert.equal(studio.calls.some((c) => c.url.pathname.endsWith("/exitSessionQueue")), false);
    const text = await res1.text();
    assert.ok(text.includes("[DONE]"));

    await new Promise((r) => setTimeout(r, 10));
    const exit = studio.calls.find((c) => c.url.pathname.endsWith("/exitSessionQueue"));
    assert.ok(exit);
    assert.equal(exit.url.searchParams.get("modelId"), "GLM-5.3");

    const firstChat = studio.calls.find((c) => c.url.pathname.endsWith("/chat/completions"));
    assert.equal(firstChat.headers.get("accept"), "text/event-stream, */*");
    assert.equal(firstChat.headers.get("lang"), "en");
    assert.equal(firstChat.headers.get("x-stainless-os"), null);
    assert.equal(firstChat.headers.get("x-deveco-agent"), null);
    assert.equal(firstChat.headers.get("user-agent"), "deveco/0.3.1");
    assert.equal(firstChat.headers.get("x-deveco-client"), "deveco-code@0.3.1");

    // Tool-call continuation for the same user message reuses X-DevEco-Task
    const toolRes = await loaded.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      headers: { "x-deveco-session": "ses_1" },
      body: JSON.stringify({
        model: "GLM-5.3",
        stream: true,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "" },
          { role: "tool", content: "ok" },
        ],
      }),
    });
    await toolRes.text();
    const toolTurnChat = studio.calls.filter((c) => c.url.pathname.endsWith("/chat/completions")).at(-1);
    assert.equal(toolTurnChat.headers.get("x-deveco-task"), firstChat.headers.get("x-deveco-task"));

    await loaded.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      headers: { "x-deveco-session": "ses_1", accept: "text/event-stream" },
      body: JSON.stringify({ model: "GLM-5.3", messages: [{ role: "user", content: "next" }] }),
    });
    const secondChat = studio.calls.find((c) => c.url.pathname.endsWith("/no-stream/chat/completions"));
    assert.ok(secondChat);
    assert.equal(secondChat.headers.get("accept"), "application/json, */*");
    assert.equal(secondChat.headers.get("Chat-Id"), firstChat.headers.get("Chat-Id"));
    assert.notEqual(secondChat.headers.get("x-deveco-task"), firstChat.headers.get("x-deveco-task"));
  });

  test("reads local improvement-consent.json (0.3.1+) with kv.json fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deveco-kv-"));
    try {
      assert.equal(readLocalImprovementEnabled({ env: {}, home: dir, userId: "1234567" }), false);
      const stateDir = join(dir, ".local", "state", "deveco");
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(stateDir, "kv.json"), JSON.stringify({ deveco_tool_improvement_enabled: true }));
      assert.equal(readLocalImprovementEnabled({ env: {}, home: dir, userId: "1234567" }), true);

      const acctHash = createHash("sha256").update("1234567").digest("hex").slice(0, 16);
      await writeFile(
        join(stateDir, "improvement-consent.json"),
        JSON.stringify({ schemaVersion: 1, accounts: { [acctHash]: { granted: false, at: 1 } } }),
      );
      assert.equal(readLocalImprovementEnabled({ env: {}, home: dir, userId: "1234567" }), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("retries once with refreshed access token on upstream 401", async () => {
    let chatCalls = 0;
    const studio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/chat/completions": ({ headers }) => {
        chatCalls++;
        if (headers.get("authorization") === "Bearer at-1") {
          return jsonRes(401, { error: { message: "expired" } });
        }
        return jsonRes(200, { choices: [{ delta: { content: "retried" } }] });
      },
    });
    const p = makePlugin(studio, { now: () => 0 });
    const loaded = await p.auth.loader(async () => auth);
    const res = await loaded.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(chatCalls, 2);
    await res.text();
  });

  test("blocks European timezone with 451 and X-Magpie-Sign-In: kept", async () => {
    assert.equal(europeanTimezone("Europe/Berlin"), true);
    assert.equal(europeanTimezone("Asia/Shanghai"), false);
    const studio = fakeStudio();
    const p = makePlugin(studio, { timezone: () => "Europe/Paris" });
    const loaded = await p.auth.loader(async () => auth);
    const res = await loaded.fetch(`${MAAS}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(res.status, 451);
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept");
    assert.equal(studio.calls.length, 0);
  });

  test("unwraps HTTP 200 JSON and SSE first-frame refusals and releases queue", async () => {
    const jsonRefusalStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/no-stream/chat/completions": () =>
        jsonRes(200, { error: { code: "403", type: "UserSessionLimitExceeded", message: "too many" } }),
    });
    const pJson = makePlugin(jsonRefusalStudio, { now: () => 0 });
    const lJson = await pJson.auth.loader(async () => auth);
    const rJson = await lJson.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rJson.status, 403);
    assert.ok(jsonRefusalStudio.calls.some((c) => c.url.pathname.endsWith("/exitSessionQueue")));

    const sseRefusalStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/chat/completions": () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  'data: {"error":{"code":429,"message":"queue busy"}}\n\n',
                ),
              );
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    const pSse = makePlugin(sseRefusalStudio, { now: () => 0, retryDelayMs: 5 });
    const lSse = await pSse.auth.loader(async () => auth);
    const rSse = await lSse.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rSse.status, 429);
    const errBody = await rSse.json();
    assert.equal(errBody.error.code, 429);
    assert.ok(sseRefusalStudio.calls.some((c) => c.url.pathname.endsWith("/exitSessionQueue")));

    // WaitingInLine code "406" (top-level SSE, HTTP 200 JSON, and direct HTTP 406) maps to 429 immediately
    let waitSseCalls = 0;
    const waitSseStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/chat/completions": () => {
        waitSseCalls++;
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  'data: {"message":"当前模型服务繁忙，您已进入排队队列","type":"WaitingInLine","code":"406"}\n\n',
                ),
              );
              c.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const rWaitSse = await (await makePlugin(waitSseStudio, { now: () => 0 }).auth.loader(async () => auth)).fetch(
      `${MAAS}/chat/completions`,
      {
        method: "POST",
        body: JSON.stringify({ model: "DeepSeek-V4.1-Flash-1017", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
    );
    assert.equal(rWaitSse.status, 429);
    assert.equal(rWaitSse.headers.get("X-Magpie-Sign-In"), "kept");
    assert.equal(waitSseCalls, 1);

    const waitDirectStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/no-stream/chat/completions": () =>
        jsonRes(406, { message: "当前模型服务繁忙，您已进入排队队列", type: "WaitingInLine", code: "406" }),
    });
    const rWaitDirect = await (await makePlugin(waitDirectStudio, { now: () => 0 }).auth.loader(async () => auth)).fetch(
      `${MAAS}/chat/completions`,
      {
        method: "POST",
        body: JSON.stringify({ model: "DeepSeek-V4.1-Flash-1017", messages: [{ role: "user", content: "hi" }] }),
      },
    );
    assert.equal(rWaitDirect.status, 429);
    assert.equal(rWaitDirect.headers.get("X-Magpie-Sign-In"), "kept");

    // HTTP 403 overload ("当前内置模型服务繁忙") maps to 503 and retries once
    let busyCalls = 0;
    const busyStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/no-stream/chat/completions": () => {
        busyCalls++;
        return jsonRes(403, { message: "当前内置模型服务繁忙，请稍后重试或配置自定义模型。" });
      },
    });
    const rBusy = await (
      await makePlugin(busyStudio, { now: () => 0, retryDelayMs: 5 }).auth.loader(async () => auth)
    ).fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rBusy.status, 503);
    assert.equal(rBusy.headers.get("X-Magpie-Sign-In"), "kept");
    assert.equal(busyCalls, 2);

    // HTTP 403 UserRateLimit maps to 429 and skips local retry for immediate failover
    let rateCalls = 0;
    const userRateStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/no-stream/chat/completions": () => {
        rateCalls++;
        return jsonRes(403, { error: { type: "UserRateLimit", message: "user rate limited" } });
      },
    });
    const rUserRate = await (
      await makePlugin(userRateStudio, { now: () => 0, retryDelayMs: 5 }).auth.loader(async () => auth)
    ).fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rUserRate.status, 429);
    assert.equal(rUserRate.headers.get("X-Magpie-Sign-In"), "kept");
    assert.equal(rateCalls, 1);

    // HTTP 403 ModerationBannedWords (or wrapped 200) keeps 403 + X-Magpie-Sign-In: kept and never retries
    let banCalls = 0;
    const bannedStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/no-stream/chat/completions": () => {
        banCalls++;
        return jsonRes(403, {
          message: "您的账号存在较多异常使用记录，已被产品封禁，暂时无法使用，将于 2027-01-04 12:22 恢复。",
          type: "ModerationBannedWords",
          code: "403",
        });
      },
    });
    const rBanned = await (
      await makePlugin(bannedStudio, { now: () => 0, retryDelayMs: 5 }).auth.loader(async () => auth)
    ).fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "DeepSeek-V4.1-Flash-1017", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rBanned.status, 403);
    assert.equal(rBanned.headers.get("X-Magpie-Sign-In"), "kept");
    assert.equal(banCalls, 1);

    // provider.models does not invalidate auth on 403 ModerationBannedWords
    const bannedModelsStudio = fakeStudio({
      "GET /codeGenie/modelConfig": () =>
        jsonRes(403, { type: "ModerationBannedWords", message: "temporarily suspended" }),
    });
    const fallbackModels = await makePlugin(bannedModelsStudio, { now: () => 0 }).provider.models(
      { models: { "GLM-5.3": { id: "GLM-5.3" } } },
      { auth },
    );
    assert.ok(fallbackModels["GLM-5.3"]);
  });

  test("retries once after short backoff on 429/503 and returns 504 on idle timeout", async () => {
    let attempts = 0;
    const retryStudio = fakeStudio({
      "POST /sse/codeGenie/maas/v2/chat/completions": () => {
        attempts++;
        if (attempts === 1) {
          return jsonRes(429, { error: { message: "rate limited" } });
        }
        return jsonRes(200, { choices: [{ delta: { content: "recovered" } }] });
      },
    });
    const pRetry = makePlugin(retryStudio, { now: () => 0, retryDelayMs: 5 });
    const lRetry = await pRetry.auth.loader(async () => auth);
    const rRetry = await lRetry.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rRetry.status, 200);
    assert.equal(attempts, 2);
    await rRetry.text();

    const hangStudio = {
      calls: [],
      fetchImpl: (input, init = {}) => {
        const url = new URL(String(input));
        hangStudio.calls.push({ url, init });
        if (url.pathname.endsWith("/exitSessionQueue")) {
          return Promise.resolve(jsonRes(200, { ok: true }));
        }
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
        });
      },
    };
    const pHang = makePlugin(hangStudio, { now: () => 0, idleTimeoutMs: 25 });
    const lHang = await pHang.auth.loader(async () => auth);
    const rHang = await lHang.fetch(`${MAAS}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rHang.status, 504);
    assert.equal(rHang.headers.get("X-Magpie-Sign-In"), "kept");
    assert.ok(hangStudio.calls.some((c) => c.url.pathname.endsWith("/exitSessionQueue")));
  });
});

describe("usage", () => {
  const auth = { type: "oauth", access: "at-1", refresh: JWT, expires: 60 * 60 * 1000, username: "alice" };

  test("reads credit balance and falls back to quota windows on 409", async () => {
    const creditStudio = fakeStudio({
      "POST /codeGenie/credit/query": () =>
        jsonRes(200, { code: 200, data: { availableCredit: "70", totalUsedCredit: 30, totalGrantedCredit: 100 } }),
    });
    const u1 = await makePlugin(creditStudio, { now: () => 0 }).auth.usage(async () => auth);
    assert.equal(u1.user, "alice");
    assert.equal(u1.windows[0].balance, 70);
    assert.equal(u1.windows[0].unit, "积分");

    const quotaStudio = fakeStudio({
      "POST /codeGenie/credit/query": () => jsonRes(200, { code: 409 }),
      "POST /sse/codeGenie/queryUsageQuota": () =>
        jsonRes(200, {
          data: {
            userHourly: {
              enabled: true,
              nextResetTime: "2026-12-13T12:00:00Z",
              usage: { tokens: { total: 200, used: 50 } },
            },
          },
        }),
    });
    const u2 = await makePlugin(quotaStudio, { now: () => 0 }).auth.usage(async () => auth);
    assert.equal(u2.windows.length, 1);
    assert.equal(u2.windows[0].used, 25);
    assert.equal(u2.windows[0].amount, 50);
    assert.equal(u2.windows[0].limit, 200);
  });

  test("marks signIn expired on 401 and kept on 500", async () => {
    const s401 = fakeStudio({ "POST /codeGenie/credit/query": () => jsonRes(200, { code: 401 }) });
    const u401 = await makePlugin(s401, { now: () => 0 }).auth.usage(async () => auth);
    assert.equal(u401.signIn, "expired");

    const s500 = fakeStudio({ "POST /codeGenie/credit/query": () => jsonRes(500, { code: 500, message: "busy" }) });
    const u500 = await makePlugin(s500, { now: () => 0 }).auth.usage(async () => auth);
    assert.equal(u500.signIn, "kept");
  });

  test("decodeJwt decodes payload safely", () => {
    assert.equal(decodeJwt(JWT).userName, "alice");
    assert.deepEqual(decodeJwt("invalid"), {});
  });
});
