import { useCallback, useEffect, useReducer, useRef } from "react";
import { feedReducer, initialFeedState, FOCUS_BATCH } from "./feedReducer.js";
import {
  fetchExplorePage,
  fetchGenreBatch,
  genreOf,
  resolveBootPage,
} from "../lib/cma.js";

const PREFETCH_THRESHOLD = 8; // keep at least this many unseen cards queued

function initialBootType() {
  const firstKey = window.__lumenBoot?.visitedPages?.values?.().next?.().value;
  return typeof firstKey === "string" ? firstKey.split(":")[0] : null;
}

export function useFeed() {
  const [state, dispatch] = useReducer(feedReducer, initialFeedState);
  // index.html fires the first explore request before the bundle arrives
  // (LCP); adopt its visited-pages set and consume its promise once here.
  const visitedPages = useRef(window.__lumenBoot?.visitedPages ?? new Set());
  const lastType = useRef(initialBootType());
  const loading = useRef(false);
  const focusSeq = useRef(0); // invalidates in-flight genre fetches

  const loadMore = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const boot = window.__lumenBoot;
      window.__lumenBoot = null;
      let arts = boot ? await resolveBootPage(boot) : null;
      if (!arts) {
        const result = await fetchExplorePage(
          visitedPages.current,
          undefined,
          lastType.current,
        );
        arts = result.arts;
        lastType.current = result.type;
      }
      dispatch({ type: "EXPLORE_APPEND", arts });
    } catch {
      dispatch({
        type: "ERROR",
        message: "The collection is unreachable right now. Pull to retry.",
      });
    } finally {
      loading.current = false;
    }
  }, []);

  // Initial fill: two pages so the scroll runway starts deep.
  useEffect(() => {
    (async () => {
      await loadMore();
      loadMore();
    })();
  }, [loadMore]);

  /**
   * The double-tap. Heart animation is fired by the card itself, synchronously
   * on the tap — everything here is the data side, and it begins with an
   * optimistic skeleton splice so the transition feels instantaneous.
   */
  const focusGenre = useCallback(
    async (art) => {
      const genre = genreOf(art);
      if (!genre) return; // no genre metadata: heart still plays, feed unchanged

      const seq = ++focusSeq.current;
      const placeholderKeys = Array.from(
        { length: 3 },
        (_, i) => `sk-${seq}-${i}`,
      );
      dispatch({
        type: "FOCUS_START",
        genre,
        anchorArtId: art.id,
        placeholderKeys,
      });

      try {
        const exclude = new Set(stateRef.current.seenIds);
        exclude.add(art.id);
        const arts = await fetchGenreBatch(art, exclude, FOCUS_BATCH);
        if (focusSeq.current !== seq) return; // superseded by a newer tap
        dispatch({ type: "FOCUS_FILL", arts, placeholderKeys });
      } catch {
        if (focusSeq.current !== seq) return;
        dispatch({ type: "FOCUS_ABORT", placeholderKeys });
      }
    },
    [], // stateRef keeps this callback stable
  );

  // A ref mirror of state so focusGenre can read fresh seenIds without
  // re-creating the callback (and re-rendering every card) on each append.
  const stateRef = useRef(state);
  stateRef.current = state;

  const markSeen = useCallback((artId) => {
    dispatch({ type: "ITEM_SEEN", artId });
  }, []);

  return { state, loadMore, focusGenre, markSeen, PREFETCH_THRESHOLD };
}
