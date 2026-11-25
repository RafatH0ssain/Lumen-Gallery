/**
 * The API answers only on the custom domain. lumen-gallery.pages.dev serves the
 * same functions but skips the zone's WAF and rate-limiting rules on
 * rafathossain.com, so it would be the way around them (localhost stays allowed
 * for `wrangler pages dev`).
 *
 * Also attaches baseline security headers to every /api/* response, since
 * Cloudflare Pages `public/_headers` only applies to static assets and not
 * Pages Functions. Scoped to /api/* so static assets never become metered
 * function invocations.
 */
const ALLOWED_HOSTS = new Set([
  "lumen.rafathossain.com",
  "localhost",
  "127.0.0.1",
]);

export async function onRequest({ request, next }) {
  const url = new URL(request.url);
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    return new Response("Not found", {
      status: 404,
      headers: {
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  }

  const res = await next();
  const headers = new Headers(res.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if (url.pathname === "/api/contact" || res.status >= 400) {
    headers.set("cache-control", "no-store");
  }

  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
