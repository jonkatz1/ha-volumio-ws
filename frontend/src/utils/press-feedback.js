/**
 * A button answers the finger at once, whatever the player does later: a short flash that starts with the next
 * frame. One listener for everything under `root`, also inside other shadow roots.
 */
let pressedAt = -Infinity;

export function showPresses(root) {
  const press = (e) => {
    pressedAt = e.timeStamp;
    const button = e.composedPath().find((n) => n.localName === "button");
    if (!button || button.disabled) return;
    button.animate([{ transform: "scale(0.86)", opacity: 0.55 }, { transform: "scale(1)", opacity: 1 }], { duration: 220, easing: "ease-out" });
  };
  root.addEventListener("pointerdown", press);
  return () => root.removeEventListener("pointerdown", press);
}

/** When the finger came down for what is being done now (performance.now()'s clock), or now. */
export function touchedAt() {
  const now = performance.now();
  return now - pressedAt < 1500 ? pressedAt : now;
}
