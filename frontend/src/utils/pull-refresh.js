/**
 * Pull to refresh for the phone app (P9-A): dragging down from the top of the scroller.
 *
 * attachPullToRefresh(host, {
 *   scroller,   // () => the scrolling element now on screen, or null
 *   enabled,    // () => can this view be refreshed?
 *   onChange,   // (phase) => void: "" | "pull" | "release" | "busy"
 *   refresh,    // () => Promise
 * }) -> detach()
 *
 * Listeners are passive: a normal scroll is never delayed or prevented.
 */

const RELEASE_PX = 90;
const SHOW_PX = 20;

export function attachPullToRefresh(host, { scroller, enabled, onChange, refresh }) {
  let start = null; // { x, y } while a drag that began at the top is under way
  let phase = "";
  const set = (next) => {
    if (next === phase) return;
    phase = next;
    onChange(next);
  };

  const onStart = (e) => {
    start = null;
    if (phase === "busy" || e.touches.length !== 1 || !enabled()) return;
    const el = scroller();
    if (!el || el.scrollTop > 0 || !e.composedPath().includes(el)) return;
    start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };
  const onMove = (e) => {
    if (!start) return;
    const dx = Math.abs(e.touches[0].clientX - start.x);
    const dy = e.touches[0].clientY - start.y;
    if (scroller()?.scrollTop > 0 || dx > Math.max(dy, SHOW_PX)) {
      start = null;
      set("");
      return;
    }
    set(dy >= RELEASE_PX ? "release" : dy >= SHOW_PX ? "pull" : "");
  };
  const onEnd = async (e) => {
    if (!start) return;
    start = null;
    if (phase !== "release" || e.type === "touchcancel") {
      set("");
      return;
    }
    set("busy");
    try {
      await refresh();
    } finally {
      set("");
    }
  };

  const listeners = [["touchstart", onStart], ["touchmove", onMove], ["touchend", onEnd], ["touchcancel", onEnd]];
  for (const [type, fn] of listeners) host.addEventListener(type, fn, { passive: true });
  return () => {
    for (const [type, fn] of listeners) host.removeEventListener(type, fn);
  };
}
