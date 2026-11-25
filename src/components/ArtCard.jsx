import { memo, useCallback, useEffect, useRef, useState } from "react";
import { imageUrl, genreOf } from "../lib/cma.js";
import { useDoubleTap } from "../hooks/useDoubleTap.js";
import DocentNote from "./DocentNote.jsx";
import HeartBurst from "./HeartBurst.jsx";

function ArtCard({
  art,
  focusGenre,
  onFocusRequest,
  onScrolledPast,
  onView,
  eager,
}) {
  const [heartAt, setHeartAt] = useState(null);
  // Hold the real image back until the card is within ~2.5 viewports AND the
  // page has loaded (so upcoming artworks never contend with the LCP image).
  const [showImage, setShowImage] = useState(Boolean(eager));
  const [imgError, setImgError] = useState(false);
  // Active = mostly on screen; drives the ambient wash + placard entrance.
  const [active, setActive] = useState(false);
  // Nearby = within ~1 viewport; keeps the blurred ambient GPU layer mounted
  // only for visible/adjacent cards instead of the entire scroll history.
  const [nearby, setNearby] = useState(Boolean(eager));
  const zoneRef = useRef(null);
  const cardRef = useRef(null);
  const genre = genreOf(art);

  useEffect(() => {
    if (showImage) return;
    const el = cardRef.current;
    if (!el) return;
    let cancelled = false;
    const reveal = () => !cancelled && setShowImage(true);
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        io.disconnect();
        if (document.readyState === "complete") reveal();
        else window.addEventListener("load", reveal, { once: true });
      },
      { rootMargin: "250% 0px" },
    );
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
      window.removeEventListener("load", reveal);
    };
  }, [showImage]);

  // Track proximity to mount the blurred ambient wash only near the viewport.
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => setNearby(entry.isIntersecting),
      { rootMargin: "100% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // "Seen" for the engagement loop = card fully scrolled past (above
  // viewport). The same observer drives the active state for the entrance
  // animation and ambient light.
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        setActive(entry.intersectionRatio >= 0.55);
        if (!entry.isIntersecting && entry.boundingClientRect.bottom < 0) {
          onScrolledPast(art.id);
        }
      },
      { threshold: [0, 0.55] },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [art.id, onScrolledPast]);

  const handleDoubleTap = useCallback(
    (e) => {
      // Feedback first, data second — the burst is what makes it feel instant.
      const rect = zoneRef.current.getBoundingClientRect();
      setHeartAt({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      onFocusRequest(art);
    },
    [art, onFocusRequest],
  );

  const handleSingleTap = useCallback(() => onView(art), [art, onView]);
  const clearHeart = useCallback(() => setHeartAt(null), []);

  const tapHandlers = useDoubleTap(handleDoubleTap, handleSingleTap);

  return (
    <article ref={cardRef} className="art-card relative" data-active={active}>
      {/* Ambient picture-light spill from the artwork itself. Mounted only
          while near the viewport to keep GPU blur and bitmap memory bounded. */}
      {showImage && (nearby || active) && !imgError && (
        <img
          src={imageUrl(art)}
          alt=""
          aria-hidden="true"
          decoding="async"
          className="ambient absolute inset-0 h-full w-full object-cover"
        />
      )}

      {/* The artwork, framed and centered on its stage. */}
      <div
        ref={zoneRef}
        className="art-zone flex items-center justify-center px-5"
      >
        <button
          type="button"
          className="art-frame relative block p-0"
          style={{
            "--ar": art.aspect,
            aspectRatio: art.aspect,
          }}
          {...tapHandlers}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onView(art);
            }
          }}
          aria-label={`View “${art.title}” enlarged. Double-tap to see more like this.`}
        >
          {showImage && !imgError && (
            <img
              src={imageUrl(art)}
              alt={art.title}
              loading={eager ? "eager" : "lazy"}
              fetchpriority={eager ? "high" : undefined}
              decoding="async"
              draggable={false}
              onError={() => setImgError(true)}
              className="block h-full w-full object-cover"
            />
          )}
          {imgError && (
            <span className="flex h-full w-full items-center justify-center px-4 text-center text-[11px] font-semibold uppercase tracking-[0.18em] text-paper-dim">
              Image unavailable
            </span>
          )}
        </button>
        {heartAt && <HeartBurst at={heartAt} onDone={clearHeart} />}
      </div>

      {/* The wall label — a De Stijl block: paper, hard keyline, colour edge. */}
      <div className="placard-zone placard-wrap w-full max-w-2xl mx-auto px-5 pb-8">
        {focusGenre && (
          <p className="mb-2 pl-1 inline-block bg-red text-paper text-[10px] font-bold tracking-[0.22em] uppercase px-2 py-1">
            More · {focusGenre}
          </p>
        )}
        <div className="placard ml-auto mr-0 relative w-[92%] max-w-md px-5 py-4">
          <span
            aria-hidden="true"
            className="absolute -top-3 -right-3 h-8 w-8 bg-yellow border-2 border-ink"
          />
          <h2 className="font-display font-extrabold uppercase tracking-tight text-lg sm:text-xl leading-[1.05] pr-6">
            {art.title}
          </h2>
          <p className="text-xs font-semibold uppercase tracking-wide mt-2 whitespace-pre-line opacity-80">
            {art.artist_display}
          </p>
          <p className="text-[11px] font-medium uppercase tracking-wide mt-1 opacity-70">
            {art.date_display}
            {art.medium_display ? ` · ${art.medium_display}` : ""}
          </p>

          <DocentNote
            artId={art.id}
            action={
              genre && (
                <button
                  type="button"
                  onClick={() => onFocusRequest(art)}
                  className="whitespace-nowrap text-[11px] font-bold tracking-[0.12em] uppercase text-red hover:bg-red hover:text-paper px-1 -mx-1 shrink-0 transition-colors"
                  aria-label={`More like this, from ${genre}`}
                >
                  More like this →
                </button>
              )
            }
          />
        </div>
      </div>
    </article>
  );
}

export default memo(ArtCard);
