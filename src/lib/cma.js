/**
 * Cleveland Museum of Art Open Access API client.
 * Free, keyless, CC0, called directly from the browser — no proxy needed.
 * Docs: https://openaccess-api.clevelandart.org/
 *
 * ── Why not the Art Institute of Chicago? ────────────────────────────────
 * The original build used AIC. Since 2025-12-05 their IIIF image host
 * (www.artic.edu/iiif/2) returns 403 to every programmatic request:
 *
 *     cf-mitigated: challenge
 *     cross-origin-resource-policy: same-origin
 *
 * Two separately-fatal blockers — a Cloudflare JS challenge an <img>
 * subresource can never solve, plus CORP forbidding cross-origin embedding
 * even on a 200. Verified blocked from residential, cellular, datacenter and
 * Cloudflare-edge vantage points, so a server-side proxy does NOT recover it.
 * Their metadata host (api.artic.edu) still works, which is why the old build
 * rendered placards and blurred backdrops but never a single artwork.
 * Upstream: art-institute-of-chicago/data-aggregator#151 (closed, unfixed).
 */

const API = "https://openaccess-api.clevelandart.org/api/artworks";

// Only what the feed renders — the full record is ~18KB each, this is ~1.9KB.
export const FIELDS = [
  "id",
  "title",
  "creators",
  "creation_date",
  "technique",
  "type",
  "culture",
  "images",
].join(",");

export const PAGE_SIZE = 12;

// CMA imposes no deep-pagination cap: verified reachable through skip=41,510,
// the last record of the CC0-with-image corpus.
// The only types the gallery hangs — leaving out ceramics, armour, furniture
// and jewellery. `weight` is hand-set rather than proportional to `total` so
// Print doesn't dominate the wall. `total` is seeded and re-synced per response.
export const CLASSIC_TYPES = [
  { type: "Painting", weight: 30, total: 3955 },
  { type: "Print", weight: 20, total: 10825 },
  { type: "Drawing", weight: 15, total: 1995 },
  { type: "Sculpture", weight: 15, total: 1979 },
  { type: "Photograph", weight: 10, total: 989 },
  { type: "Portrait Miniature", weight: 5, total: 164 },
  { type: "Tapestry", weight: 3, total: 58 },
];

// Exclude blank or text-only manuscript folios that read like filler cards.
const EXCLUDED_TITLE_RE = /\b(text page|blank)\b/i;

// Match multi-folio / series titles so a contiguous CMA page doesn't hang
// 10 pages from the same manuscript or album back to back.
const SERIES_PREFIX_RE = /^(?:page|folio|leaf|plate|sheet|illustration)\s+from\s+/i;

export function isExcludedTitle(title) {
  return typeof title === "string" && EXCLUDED_TITLE_RE.test(title);
}

export function seriesKeyOf(art) {
  const title = (art?.title ?? "").trim();
  if (!title) return null;
  const colonIdx = title.indexOf(":");
  if (colonIdx > 4) {
    return title.slice(0, colonIdx).trim().toLowerCase();
  }
  if (SERIES_PREFIX_RE.test(title)) {
    const base = title.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
    return base || null;
  }
  return null;
}

/**
 * Deduplicate/cap series clusters within a batch and shuffle so contiguous
 * CMA accession runs (manuscripts, sketchbooks, print albums) don't appear
 * back to back. Keeps index 0 pinned when `preserveFirst` is true so the
 * boot-time LCP preload in index.html still matches the first card.
 */
export function declutterBatch(
  arts,
  { preserveFirst = false, maxPerSeries = 1, rng = Math.random } = {},
) {
  if (!arts.length) return [];

  const capSeries = (cap) => {
    const counts = new Map();
    const kept = [];
    for (const art of arts) {
      const key = seriesKeyOf(art);
      if (key) {
        const n = counts.get(key) ?? 0;
        if (n >= cap) continue;
        counts.set(key, n + 1);
      }
      kept.push(art);
    }
    return kept;
  };

  let filtered = capSeries(maxPerSeries);
  // If a batch was almost entirely one series, relax cap slightly rather than
  // collapsing to a single card.
  if (filtered.length < 4 && arts.length >= 4 && maxPerSeries < 2) {
    filtered = capSeries(2);
  }

  const head = preserveFirst ? [filtered[0]] : [];
  const rest = preserveFirst ? filtered.slice(1) : [...filtered];

  // Fisher-Yates shuffle on the movable tail.
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }

  // Soft de-adjacency: avoid two works by the same named artist back to back.
  const ordered = [...head, ...rest];
  for (let i = 1; i < ordered.length; i++) {
    const prevArtist = ordered[i - 1].artist_display;
    if (
      prevArtist &&
      prevArtist !== "Maker unrecorded" &&
      ordered[i].artist_display === prevArtist
    ) {
      const swapIdx = ordered.findIndex(
        (candidate, idx) => idx > i && candidate.artist_display !== prevArtist,
      );
      if (swapIdx !== -1) {
        [ordered[i], ordered[swapIdx]] = [ordered[swapIdx], ordered[i]];
      }
    }
  }

  return ordered;
}

/**
 * CMA accepts exactly ONE `type` per request — repeating the param keeps only
 * the last, and comma or pipe lists return nothing. Avoid repeating the
 * immediately previous type so consecutive batches vary across mediums.
 */
function pickType(avoidType = null) {
  const pool =
    avoidType && CLASSIC_TYPES.length > 1
      ? CLASSIC_TYPES.filter((t) => t.type !== avoidType)
      : CLASSIC_TYPES;
  const sum = pool.reduce((n, t) => n + t.weight, 0);
  let r = Math.random() * sum;
  for (const t of pool) if ((r -= t.weight) < 0) return t;
  return pool[0];
}

/**
 * Pick an unvisited page within `type`'s own pool, counting only visited
 * pages belonging to `type` rather than global visitedPages.size.
 */
export function pickUnvisitedPage(
  type,
  maxPage,
  visitedPages,
  rng = Math.random,
) {
  const prefix = `${type}:`;
  let visitedForType = 0;
  for (const k of visitedPages) {
    if (k.startsWith(prefix)) visitedForType++;
  }

  if (visitedForType >= maxPage) {
    return Math.floor(rng() * maxPage);
  }

  // For small pools or mostly-visited pools, sample directly from remaining pages.
  if (maxPage <= 64 || visitedForType > maxPage * 0.6) {
    const remaining = [];
    for (let p = 0; p < maxPage; p++) {
      if (!visitedPages.has(`${prefix}${p}`)) remaining.push(p);
    }
    if (remaining.length) {
      return remaining[Math.floor(rng() * remaining.length)];
    }
  }

  let page;
  let guard = 0;
  do {
    page = Math.floor(rng() * maxPage);
    guard++;
  } while (visitedPages.has(`${prefix}${page}`) && guard < 100);
  return page;
}

/**
 * CMA serves three fixed renditions per work — `web` (~900px, ~400KB),
 * `print` (~3400px, ~5MB) and `full` (.tif, often >100MB).
 */
export function imageUrl(art) {
  return art.image;
}

/**
 * The genre hierarchy: Culture > Technique > Type.
 */
export function genreOf(art) {
  if (art.culture) return art.culture;
  if (art.technique) return art.technique;
  if (art.type) return art.type;
  return null;
}

function genreFieldOf(art) {
  if (art.culture) return "culture";
  if (art.technique) return "technique";
  if (art.type) return "type";
  return null;
}

export function normalize(records) {
  return records
    .filter((a) => a?.images?.web?.url && !isExcludedTitle(a.title))
    .map((a) => {
      const web = a.images.web;
      const w = Number(web.width);
      const h = Number(web.height);
      return {
        id: a.id,
        title: a.title || "Untitled",
        artist_display:
          a.creators?.[0]?.description ||
          (Array.isArray(a.culture) ? a.culture[0] : a.culture) ||
          "Maker unrecorded",
        date_display: a.creation_date || "",
        medium_display: a.technique || "",
        image: web.url,
        aspect: w && h ? w / h : 4 / 5,
        culture: Array.isArray(a.culture) ? a.culture[0] : a.culture || null,
        technique: a.technique || null,
        type: a.type || null,
      };
    });
}

async function request(params, signal) {
  const url = new URL(API);
  url.searchParams.set("has_image", "1");
  url.searchParams.set("cc0", "1");
  url.searchParams.set("fields", FIELDS);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }

  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`CMA search failed: ${res.status}`);
  const json = await res.json();
  return { arts: normalize(json.data ?? []), total: json.info?.total ?? 0 };
}

/**
 * Consume the boot-time explore fetch fired inline in index.html (which
 * duplicates the explore query — keep the two in sync). Preserves index 0
 * if it matches the preloaded LCP image while de-clustering/shuffling the rest.
 */
export async function resolveBootPage(boot) {
  try {
    const res = await boot.firstPage;
    if (!res?.ok) return null;
    const json = await res.json();
    const raw = json.data ?? [];
    const firstRaw = raw.find((a) => a?.images?.web?.url);
    const preserveFirst = Boolean(firstRaw && !isExcludedTitle(firstRaw.title));
    const arts = declutterBatch(normalize(raw), { preserveFirst });
    return arts.length ? arts : null;
  } catch {
    return null;
  }
}

/**
 * EXPLORE mode: a pseudo-random page of CC0 works with images, drawn from
 * one randomly chosen fine-art type (avoiding `avoidType`). If blank/series
 * filtering leaves a thin batch (< 4 works), draws a second distinct type and
 * merges so the runway stays rich and varied.
 */
export async function fetchExplorePage(visitedPages, signal, avoidType = null) {
  const combined = [];
  const seen = new Set();
  let lastType = avoidType;

  for (let attempt = 0; attempt < 2 && combined.length < 4; attempt++) {
    const entry = pickType(lastType);
    lastType = entry.type;
    const maxPage = Math.max(1, Math.floor(entry.total / PAGE_SIZE));
    const page = pickUnvisitedPage(entry.type, maxPage, visitedPages);
    visitedPages.add(`${entry.type}:${page}`);

    const { arts, total } = await request(
      { type: entry.type, skip: page * PAGE_SIZE, limit: PAGE_SIZE },
      signal,
    );
    if (total) entry.total = total;

    for (const a of declutterBatch(arts)) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        combined.push(a);
      }
    }
  }

  return { arts: declutterBatch(combined), type: lastType };
}

const genreTotals = new Map();

/**
 * FOCUSED mode: same-genre works for the double-tapped artwork.
 */
export async function fetchGenreBatch(art, excludeIds, count, signal) {
  const primary = genreFieldOf(art);
  if (!primary) return [];

  const tiers = ["culture", "technique", "type"];
  const order = [primary, ...tiers.filter((t) => t !== primary)];

  const taken = new Set(excludeIds);
  const window = count + 10;

  for (const field of order) {
    const value = art[field];
    if (!value) continue;

    const known = genreTotals.get(`${field}:${value}:${art.type ?? ""}`);
    const maxSkip = known === undefined ? 0 : Math.max(0, known - window);
    const skip = maxSkip > 0 ? Math.floor(Math.random() * (maxSkip + 1)) : 0;

    const { arts, total } = await request(
      { [field]: value, type: art.type, limit: window, skip },
      signal,
    );
    genreTotals.set(`${field}:${value}:${art.type ?? ""}`, total);

    const collected = [];
    for (const a of declutterBatch(arts, { maxPerSeries: 2 })) {
      if (taken.has(a.id)) continue;
      taken.add(a.id);
      collected.push(a);
      if (collected.length === count) break;
    }
    if (collected.length) return collected;
  }

  return [];
}
