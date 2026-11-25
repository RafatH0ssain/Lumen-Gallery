import { useCallback, useEffect, useRef } from "react";

const WINDOW_MS = 300;
const MAX_DRIFT_PX = 30;
const MAX_TAP_MOVE_PX = 8;

/**
 * Tap detection on pointer events rather than `dblclick`, so touch and
 * mouse behave identically and we control the timing window. Pair with
 * `touch-action: manipulation` on the element to suppress double-tap zoom.
 *
 * Guards against right-clicks (non-primary mouse buttons) and scroll drags
 * (movement > 8px between pointerdown and pointerup).
 *
 * A single tap can't be known to be single until the double-tap window
 * closes, so `onSingleTap` fires WINDOW_MS after an unpaired tap — the
 * standard trade-off for supporting both gestures on one surface.
 */
export function useDoubleTap(onDoubleTap, onSingleTap) {
  const down = useRef(null);
  const last = useRef({ t: 0, x: 0, y: 0 });
  const singleTimer = useRef(null);

  useEffect(() => () => clearTimeout(singleTimer.current), []);

  const onPointerDown = useCallback((e) => {
    if (e.pointerType === "mouse" && e.button !== 0) {
      down.current = null;
      return;
    }
    down.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  }, []);

  const onPointerCancel = useCallback(() => {
    down.current = null;
  }, []);

  const onPointerUp = useCallback(
    (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const start = down.current;
      down.current = null;
      if (!start || start.id !== e.pointerId) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > MAX_TAP_MOVE_PX) {
        return;
      }

      const now = performance.now();
      const { t, x, y } = last.current;
      const isDouble =
        now - t < WINDOW_MS &&
        Math.hypot(e.clientX - x, e.clientY - y) < MAX_DRIFT_PX;

      clearTimeout(singleTimer.current);
      if (isDouble) {
        last.current = { t: 0, x: 0, y: 0 };
        onDoubleTap(e);
      } else {
        last.current = { t: now, x: e.clientX, y: e.clientY };
        if (onSingleTap) {
          singleTimer.current = setTimeout(() => onSingleTap(e), WINDOW_MS + 20);
        }
      }
    },
    [onDoubleTap, onSingleTap],
  );

  return { onPointerDown, onPointerUp, onPointerCancel };
}
