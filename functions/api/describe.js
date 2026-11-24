import { json, isRateLimited, isSameOriginRequest } from "../_utils.js";

/**
 * GET /api/describe?id=<cma-artwork-id>
 *
 * Defense-in-depth for a keyless, no-auth endpoint:
 *   1. Same-origin check to block third-party hotlinking.
 *   2. Edge Cache (caches.default) + KV cache-first: descriptions are
 *      deterministic per artwork, generated at most once. Edge cache hits
 *      cost zero KV ops and zero OpenAI calls.
 *   3. Input is a numeric CMA id, validated to exist in Cleveland's catalog
 *      before any OpenAI call — this endpoint cannot be used as a general
 *      LLM proxy.
 *   4. Per-IP rate limit on cache misses only (fail-closed on KV errors).
 *   5. Hard max_tokens cap here + monthly budget cap in the OpenAI dashboard.
 */
export async function onRequestGet(context) {
  const { request, env } = context;

  if (!isSameOriginRequest(request)) {
    return json({ error: "Forbidden." }, 403);
  }

  const url = new URL(request.url);
  const id = url.searchParams.get("id") ?? "";

  if (!/^\d{1,10}$/.test(id)) {
    return json({ error: "Invalid artwork id." }, 400);
  }

  // 1a. Cloudflare Edge Cache first (free, zero KV ops).
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  const edgeKey = new Request(`https://lumen.rafathossain.com/api/describe?id=${id}`);
  if (edgeCache) {
    const edgeHit = await edgeCache.match(edgeKey);
    if (edgeHit) {
      return edgeHit;
    }
  }

  // 1b. KV cache second.
  // Namespaced by source: this KV may still hold `desc:<id>` entries written
  // by the AIC build, and both catalogs use bare integers over overlapping
  // ranges. Without the prefix a CMA work could inherit the note generated
  // for an unrelated AIC work of the same id — permanently, since the cache
  // is write-once. Stale `desc:*` keys are now simply unreachable.
  const cacheKey = `desc:cma:${id}`;
  const cached = await env.LUMEN_KV.get(cacheKey);
  if (cached) {
    const resp = new Response(cached, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=86400",
        "x-lumen-cache": "hit",
      },
    });
    if (edgeCache) {
      context.waitUntil(edgeCache.put(edgeKey, resp.clone()).catch(() => {}));
    }
    return resp;
  }

  if (!env.OPENAI_API_KEY) {
    return json({ error: "Description unavailable right now." }, 503);
  }

  // 2. Rate limit only the expensive path (fail-closed on KV error).
  if (await isRateLimited(env, request, "describe", 10)) {
    return json({ error: "Too many requests. Try again in a minute." }, 429);
  }

  // 3. The id must be a real artwork — fetch its metadata (which we also
  //    need for the prompt), rejecting anything CMA doesn't recognize.
  //    Their API 404s unknown ids, which is exactly the check we want.
  //    workerd sends no User-Agent by default; set one so we identify
  //    ourselves politely to their origin.
  const artRes = await fetch(
    `https://openaccess-api.clevelandart.org/api/artworks/${id}` +
      `?fields=title,creators,creation_date,technique,type,culture`,
    {
      headers: {
        "user-agent": "lumen-gallery/2.0 (Cloudflare Pages Function)",
      },
    },
  );
  if (!artRes.ok) {
    return json({ error: "Artwork not found." }, 404);
  }
  const { data: art } = await artRes.json();
  const culture = Array.isArray(art.culture) ? art.culture[0] : art.culture;

  const prompt = [
    `Write a museum docent note (110-150 words) for this artwork:`,
    `Title: ${art.title}`,
    `Artist: ${art.creators?.[0]?.description ?? "Unknown"}`,
    `Date: ${art.creation_date ?? "Unknown"}`,
    `Medium: ${art.technique ?? "Unknown"}`,
    `Culture: ${culture ?? "Unspecified"}`,
    `Classification: ${art.type ?? "Unspecified"}`,
    ``,
    `Tone: warm, knowledgeable, conversational — a docent speaking to a`,
    `curious visitor, not an encyclopedia. Focus on what to notice and why`,
    `it matters. Do not invent specific facts (prices, provenance, quotes).`,
    `Plain prose only, no headings or lists.`,
  ].join("\n");

  const oaRes = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      stream: true,
      max_tokens: 260,
      temperature: 0.7,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!oaRes.ok || !oaRes.body) {
    return json({ error: "Description unavailable right now." }, 502);
  }

  // 4. Re-emit OpenAI's SSE as a plain text stream, accumulating the full
  //    note so it can be written through to Edge Cache and KV after close.
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));

  const transformed = oaRes.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (payload === "[DONE]") continue;
          try {
            const delta =
              JSON.parse(payload).choices?.[0]?.delta?.content ?? "";
            if (delta) {
              fullText += delta;
              controller.enqueue(encoder.encode(delta));
            }
          } catch {
            // Partial/keepalive line — ignore.
          }
        }
      },
      flush() {
        resolveDone(fullText);
      },
    }),
  );

  // Write-through cache after the stream completes, without blocking it.
  context.waitUntil(
    done.then(async (text) => {
      if (!text || text.length <= 40) return;
      const tasks = [env.LUMEN_KV.put(cacheKey, text).catch(() => {})];
      if (edgeCache) {
        const cacheResp = new Response(text, {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=86400",
            "x-lumen-cache": "hit",
          },
        });
        tasks.push(edgeCache.put(edgeKey, cacheResp).catch(() => {}));
      }
      await Promise.all(tasks);
    }),
  );

  return new Response(transformed, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-lumen-cache": "miss",
    },
  });
}
