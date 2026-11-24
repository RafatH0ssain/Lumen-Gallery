import {
  json,
  isRateLimited,
  clientIp,
  isSameOriginRequest,
  readJsonWithLimit,
} from "../_utils.js";

const MAX_BODY_BYTES = 8192;
const EXPECTED_HOSTNAME = "lumen.rafathossain.com";

/**
 * POST /api/contact  { name, email?, message, turnstileToken? }
 *
 * The one write endpoint with no auth, so it's the most defended:
 *   - same-origin check (Sec-Fetch-Site / Origin) before touching KV
 *   - 8 KB raw body ceiling before JSON.parse
 *   - strict shape/length validation & CR/LF stripping
 *   - per-IP rate limit (3/min, fail-closed)
 *   - Cloudflare Turnstile verification with hostname check (mandatory once
 *     TURNSTILE_SECRET_KEY is configured)
 * Delivery: Resend email if RESEND_API_KEY is set; otherwise notes are
 * stored in KV under `contact:*` (readable via dashboard or wrangler).
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  if (!isSameOriginRequest(request)) {
    return json({ error: "Forbidden." }, 403);
  }

  const parsed = await readJsonWithLimit(request, MAX_BODY_BYTES);
  if (parsed.error) {
    return json({ error: parsed.error }, parsed.status);
  }
  const { body } = parsed;

  const name = String(body.name ?? "").replace(/[\r\n]+/g, " ").trim();
  const email = String(body.email ?? "").trim();
  const message = String(body.message ?? "").trim();

  if (!name || name.length > 100) {
    return json({ error: "Name is required (max 100 characters)." }, 400);
  }
  if (!message || message.length > 2000) {
    return json({ error: "Message is required (max 2000 characters)." }, 400);
  }
  if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return json({ error: "That email address doesn't look right." }, 400);
  }

  if (await isRateLimited(env, request, "contact", 3)) {
    return json({ error: "Too many notes at once. Try again shortly." }, 429);
  }

  // Turnstile: opt-in via env. Once the secret exists, tokens are mandatory
  // and must belong to this site's hostname (in production).
  if (env.TURNSTILE_SECRET_KEY) {
    const token = String(body.turnstileToken ?? "");
    if (!token) return json({ error: "Verification required." }, 400);
    const verify = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secret: env.TURNSTILE_SECRET_KEY,
          response: token,
          remoteip: clientIp(request),
        }),
      },
    );
    const outcome = await verify.json().catch(() => ({ success: false }));
    const reqHost = new URL(request.url).hostname;
    const isLocal = reqHost === "localhost" || reqHost === "127.0.0.1";
    const hostOk = isLocal || outcome.hostname === EXPECTED_HOSTNAME;
    if (!outcome.success || !hostOk) {
      return json({ error: "Verification failed. Please retry." }, 400);
    }
  }

  const note = {
    name,
    email: email || null,
    message,
    at: new Date().toISOString(),
  };

  if (env.RESEND_API_KEY && env.CONTACT_TO_EMAIL) {
    const sent = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: "Lumen Gallery <onboarding@resend.dev>",
        to: [env.CONTACT_TO_EMAIL],
        reply_to: email || undefined,
        subject: `Lumen note from ${name}`,
        text: `${message}\n\n— ${name}${email ? ` <${email}>` : ""}\n${note.at}`,
      }),
    });
    if (!sent.ok) {
      // Don't lose the note if email delivery hiccups — fall through to KV.
      await storeNote(env, note);
    }
  } else {
    await storeNote(env, note);
  }

  return json({ ok: true });
}

async function storeNote(env, note) {
  const key = `contact:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
  await env.LUMEN_KV.put(key, JSON.stringify(note), {
    expirationTtl: 60 * 60 * 24 * 90, // 90 days
  });
}
