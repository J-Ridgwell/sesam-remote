import { invoke } from "@tauri-apps/api/core";

/** Im Querformat liegt die iPhone-Uhr sonst über der Sitzungsleiste.
 *  Home-Leiste und Randgesten ändern sich weiterhin nur im Vollbild. */
export function watchSystemBars(session: HTMLElement, landscapePhone: () => boolean) {
  let last: { on: boolean; hideStatusBar: boolean } | undefined;
  const sync = () => {
    const on = !session.hidden && session.classList.contains("fullscreen");
    const hideStatusBar = on || (!session.hidden && landscapePhone());
    if (last?.on === on && last.hideStatusBar === hideStatusBar) return;
    const next = { on, hideStatusBar };
    last = next;
    invoke("immersive", next).catch(() => {
      if (last === next) last = undefined;
    });
  };
  new MutationObserver(sync).observe(session, { attributes: true, attributeFilter: ["hidden", "class"] });
  window.addEventListener("resize", sync);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      last = undefined;
      sync();
    }
  });
  sync();
}
