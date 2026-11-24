const ALLOWED_HOSTS = new Set([
  "lumen.rafathossain.com",
  "localhost",
  "127.0.0.1",
]);

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export function clientIp(request) {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

/**
 * Reject cross-site browser requests cheaply before touching KV or paid APIs.
 * Checks Fetch Metadata (`Sec-Fetch-Site`) and `Origin` when present.
 */
export function isSameOriginRequest(request) {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!ALLOWED_HOSTS.has(parsed.hostname)) return false;
      if (parsed.hostname === "lumen.rafathossain.com" && parsed.protocol !== "https:") {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Parse a JSON request body with a strict byte ceiling before JSON.parse runs.
 */
export async function readJsonWithLimit(request, maxBytes = 8192) {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > maxBytes) {
      return { error: "Request too large.", status: 413 };
    }
  }

  let raw;
  try {
    raw = await request.text();
  } catch {
    return { error: "Invalid request body.", status: 400 };
  }

  if (new TextEncoder().encode(raw).byteLength > maxBytes) {
    return { error: "Request too large.", status: 413 };
  }

  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { error: "Invalid request body.", status: 400 };
    }
    return { body };
  } catch {
    return { error: "Invalid request body.", status: 400 };
  }
}

/**
 * Best-effort fixed-window rate limiter on Workers KV.
 * Fails closed on KV errors (e.g. if the free daily KV write quota is hit)
 * so quota exhaustion cannot disable rate limiting on paid/write endpoints.
 *
 * Returns true if the request should be rejected.
 */
export async function isRateLimited(env, request, bucket, perMinute) {
  try {
    const minute = Math.floor(Date.now() / 60_000);
    const key = `rl:${bucket}:${clientIp(request)}:${minute}`;
    const count = parseInt((await env.LUMEN_KV.get(key)) ?? "0", 10);
    if (count >= perMinute) return true;
    await env.LUMEN_KV.put(key, String(count + 1), { expirationTtl: 120 });
    return false;
  } catch {
    // Fail closed so KV write quota exhaustion cannot bypass rate limiting.
    return true;
  }
}
