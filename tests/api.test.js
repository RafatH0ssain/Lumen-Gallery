import { test } from "node:test";
import assert from "node:assert/strict";
import { onRequest as apiMiddleware } from "../functions/api/_middleware.js";
import { onRequestPost as contactPost } from "../functions/api/contact.js";
import { onRequestGet as describeGet } from "../functions/api/describe.js";

function makeMemoryKv() {
  const store = new Map();
  let puts = 0;
  return {
    store,
    get puts() {
      return puts;
    },
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      puts++;
      store.set(key, value);
    },
  };
}

test("API middleware blocks pages.dev and attaches security headers on custom domain", async () => {
  const blocked = await apiMiddleware({
    request: new Request("https://lumen-gallery.pages.dev/api/describe?id=1"),
    next: async () => new Response("ok"),
  });
  assert.equal(blocked.status, 404);
  assert.equal(blocked.headers.get("x-content-type-options"), "nosniff");

  const ok = await apiMiddleware({
    request: new Request("https://lumen.rafathossain.com/api/contact", {
      method: "POST",
    }),
    next: async () => new Response('{"ok":true}', { status: 200 }),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.equal(ok.headers.get("x-frame-options"), "DENY");
  assert.equal(ok.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(ok.headers.get("cache-control"), "no-store");
});

test("contact fails closed in prod if TURNSTILE_SECRET_KEY is missing without touching KV", async () => {
  const kv = makeMemoryKv();
  const res = await contactPost({
    request: new Request("https://lumen.rafathossain.com/api/contact", {
      method: "POST",
      headers: {
        origin: "https://lumen.rafathossain.com",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Rafat", message: "Hello" }),
    }),
    env: { LUMEN_KV: kv },
  });
  assert.equal(res.status, 503);
  assert.equal(kv.puts, 0);
});

test("contact verifies Turnstile before burning a KV rate-limit write", async () => {
  const kv = makeMemoryKv();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ success: false }),
      { status: 200 },
    );
  try {
    const res = await contactPost({
      request: new Request("https://lumen.rafathossain.com/api/contact", {
        method: "POST",
        headers: {
          origin: "https://lumen.rafathossain.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Rafat",
          message: "Hello",
          turnstileToken: "bad-token",
        }),
      }),
      env: { LUMEN_KV: kv, TURNSTILE_SECRET_KEY: "secret" },
    });
    assert.equal(res.status, 400);
    assert.equal(kv.puts, 0, "Turnstile failure must not burn KV writes");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("describe rejects non-CC0 or non-fine-art CMA records before calling OpenAI", async () => {
  const kv = makeMemoryKv();
  let openaiCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("clevelandart.org")) {
      return new Response(
        JSON.stringify({
          data: {
            title: "Clay Pot",
            type: "Ceramic",
            share_license_status: "CC0",
            images: { web: { url: "https://example.test/pot.jpg" } },
          },
        }),
        { status: 200 },
      );
    }
    openaiCalled = true;
    return new Response("", { status: 500 });
  };
  try {
    const res = await describeGet({
      request: new Request("https://lumen.rafathossain.com/api/describe?id=12345"),
      env: { LUMEN_KV: kv, OPENAI_API_KEY: "sk-test" },
      waitUntil() {},
    });
    assert.equal(res.status, 404);
    assert.equal(openaiCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("describe persists note to KV via tee() even if client cancels stream early", async () => {
  const kv = makeMemoryKv();
  const encoder = new TextEncoder();
  const sseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'data: {"choices":[{"delta":{"content":"A luminous study of light and stone across the fort walls, "}}]}\n\n',
        ),
      );
      controller.enqueue(
        encoder.encode(
          'data: {"choices":[{"delta":{"content":"captured with careful tonal balance and quiet atmospheric depth."}}]}\n\n',
        ),
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  const pending = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("clevelandart.org")) {
      return new Response(
        JSON.stringify({
          data: {
            title: "Agra. The Fort",
            type: "Photograph",
            share_license_status: "CC0",
            images: { web: { url: "https://example.test/fort.jpg" } },
          },
        }),
        { status: 200 },
      );
    }
    return new Response(sseBody, { status: 200 });
  };

  try {
    const res = await describeGet({
      request: new Request("https://lumen.rafathossain.com/api/describe?id=313226"),
      env: { LUMEN_KV: kv, OPENAI_API_KEY: "sk-test" },
      waitUntil(p) {
        pending.push(p);
      },
    });
    assert.equal(res.status, 200);
    // Simulate immediate client abort before reading the stream.
    await res.body.cancel();
    await Promise.all(pending);

    const cached = kv.store.get("desc:cma:313226");
    assert.ok(cached && cached.includes("luminous study of light"));
  } finally {
    globalThis.fetch = origFetch;
  }
});
