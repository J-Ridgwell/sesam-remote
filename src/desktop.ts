import { availableMonitors, getCurrentWindow, PhysicalPosition, PhysicalSize, primaryMonitor } from "@tauri-apps/api/window";
import { tr } from "./i18n";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { api, asDataView, CERT_CHANGED, CERT_UNKNOWN, desktopProtocol } from "./api";
import { desktopFeed } from "./desktopfeed";
import { desktopFrames } from "./desktopframes";
import { ask, choose } from "./ui";
import { keysym } from "./keysym";
import { ICON } from "./icons";
import { enhanceSelect } from "./menu";
import { handoffDone, sameHost, toolButton, toolSep, type TabCtx, type TabHandle } from "./tabs";
import { saveDesktopThumb } from "./thumbs";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { desktopTouch } from "./touch";
import { isTouch } from "./osk";
import { remoteSize } from "./desksize";
import { explainRdpError, localNetworkHint, rejectedHint, vncAuthHint, type Hint } from "./ubuntu";
import { openHelp } from "./help";
import { listen, TauriEvent } from "@tauri-apps/api/event";
import { appSettings } from "./settings";
import { openMenu } from "./menu";
import { isMac, isMobile } from "./titlebar";
import { dropFiles } from "./dropfiles";

type Mode = "fit" | "scale" | "native";
type Key = Pick<KeyboardEvent, "code" | "key">;

/** Kleiner LRU-Speicher für Zeigerbilder (Schlüssel: Hotspot, Grösse, Prüfsumme der Pixel). */
const cursorCache = new Map<string, string>();
/** FNV-1a über die Pixel: schnell und reicht, um gleiche Zeiger zu erkennen. */
function cursorHash(px: Uint8ClampedArray) {
  let h = 0x811c9dc5;
  for (let i = 0; i < px.length; i++) h = Math.imul(h ^ px[i], 0x01000193);
  return (h >>> 0).toString(36);
}

/** Desktop über VNC oder RDP als Tab; Anzeige, Modi und Eingabe-Logik sind gemeinsam. */
export function desktopTab(ctx: TabCtx): TabHandle {
  const c = ctx.conn;
  const $ = <T extends HTMLElement>(sel: string) => ctx.toolbar.querySelector(sel) as T;
  const rdp = desktopProtocol(c) === "rdp";
  ctx.setSub(rdp ? `RDP · ${c.address}:${c.rdpPort}` : `VNC · ${c.address}:${c.vncPort}`);
  const status = ctx.status;
  status.textContent = "Verbinde …";
  let orientation = c.orientation;

  // Werkzeugleiste (pro Tab)
  ctx.toolbar.innerHTML = `
    <div class="segmented dark compact-hide" role="radiogroup" aria-label="Anzeige">
      <label title="Entfernte Auflösung folgt der Fenstergrösse"><input type="radio" name="viewMode-${ctx.id}" value="fit" />Anpassen</label>
      <label title="Bild auf Fenstergrösse skalieren"><input type="radio" name="viewMode-${ctx.id}" value="scale" />Skalieren</label>
      <label title="Originalgrösse"><input type="radio" name="viewMode-${ctx.id}" value="native" />1:1</label>
    </div>
    <select class="send-keys" aria-label="Tastenkombination senden">
      <option value="" disabled>Tasten senden …</option>
      <option value="cad">Strg+Alt+Entf</option>
      <option value="cse">Strg+Umschalt+Esc</option>
      <option value="alttab">Alt+Tab</option>
      <option value="altf4">Alt+F4</option>
      <option value="super">Windows-/Super-Taste</option>
      <option value="print">Druck</option>
    </select>`;
  enhanceSelect($<HTMLSelectElement>(".send-keys"), {
    pulldown: { label: "Tasten", icon: ICON.key },
    shortcuts: { cad: "Strg+Alt+Entf", cse: "Strg+Umschalt+Esc", alttab: "Alt+Tab", altf4: "Alt+F4" },
  });

  const wrap = Object.assign(document.createElement("div"), { className: "desktop" });
  ctx.pane.prepend(wrap);
  // Frisches Canvas pro Sitzung, damit keine alten Ereignis-Handler übrig bleiben.
  const canvas = document.createElement("canvas");
  // Zeigerbild vom Server in Pixeln der Gegenseite. Als CSS-Zeiger gilt 1 Bildpixel = 1 CSS-Pixel: auf Retina oder bei
  // einem Windows mit 150–200 % war der Zeiger dadurch doppelt so gross und unscharf. Deshalb auf die angezeigte Grösse
  // des Bildes umrechnen und in voller Bildschirmauflösung (image-set) liefern.
  let lastCursor: { hx: number; hy: number; w: number; h: number; px: Uint8ClampedArray<ArrayBuffer> } | null = null;
  const applyCursor = () => {
    if (!lastCursor || !canvas.width || !canvas.clientWidth) return;
    const { hx, hy, w, h, px } = lastCursor;
    const k = canvas.clientWidth / canvas.width; // CSS-Pixel je Pixel der Gegenseite
    const dpr = devicePixelRatio || 1;
    const cw = Math.max(1, Math.min(128, Math.round(w * k))); // Browser zeigen Zeiger bis 128 CSS-Pixel
    const ch = Math.max(1, Math.min(128, Math.round(h * k)));
    const key = `${hx},${hy},${w},${h},${cw},${ch},${dpr},${cursorHash(px)}`;
    // Gleiche Zeiger kommen immer wieder (Textcursor, Pfeil): Data-URL merken statt neu zu zeichnen.
    let url = cursorCache.get(key);
    if (url) cursorCache.delete(key);
    else {
      const src = document.createElement("canvas");
      [src.width, src.height] = [w, h];
      src.getContext("2d")!.putImageData(new ImageData(px, w, h), 0, 0);
      const c2 = document.createElement("canvas");
      [c2.width, c2.height] = [Math.round(cw * dpr), Math.round(ch * dpr)];
      const g = c2.getContext("2d")!;
      g.imageSmoothingQuality = "high";
      g.drawImage(src, 0, 0, c2.width, c2.height);
      url = c2.toDataURL();
      if (cursorCache.size >= 16) cursorCache.delete(cursorCache.keys().next().value!);
    }
    cursorCache.set(key, url); // zuletzt benutzt ans Ende (LRU)
    const x = Math.min(cw - 1, Math.round((hx * cw) / w));
    const y = Math.min(ch - 1, Math.round((hy * ch) / h));
    touch.setCursor({ url, width: cw, height: ch, x, y });
    // shortcut: ohne image-set (sehr alte WebViews) bliebe der Zeiger dpr-mal zu gross; WebView2, WKWebView und WebKitGTK können es.
    canvas.style.cursor = `url(${url}) ${x} ${y}, default`;
    canvas.style.cursor = `image-set(url(${url}) ${dpr}x) ${x} ${y}, default`;
    if (!canvas.style.cursor.includes("image-set")) canvas.style.cursor = `-webkit-image-set(url(${url}) ${dpr}x) ${x} ${y}, default`;
  };
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "Entfernter Bildschirm");
  canvas.style.visibility = "hidden"; // bis zur ersten Bildgrösse, sonst eine leere schwarze Fläche
  wrap.replaceChildren(canvas);
  const g = canvas.getContext("2d", { alpha: false })!;
  let mode: Mode = c.fitToWindow ? "fit" : "scale";
  let sid: string | null = null;
  let resizable = true;

  /** Anzeigegrösse des Canvas für Skalieren/Anpassen, Seitenverhältnis bleibt. */
  const layout = () => {
    wrap.classList.toggle("native", mode === "native");
    if (mode === "native" || !canvas.width) {
      canvas.style.width = canvas.style.height = "";
      return;
    }
    const s = Math.min(wrap.clientWidth / canvas.width, wrap.clientHeight / canvas.height);
    canvas.style.width = `${Math.floor(canvas.width * s)}px`;
    canvas.style.height = `${Math.floor(canvas.height * s)}px`;
  };

  /** Gewünschte entfernte Auflösung: Fenstergrösse, bei Hochformat hochkant. */
  const wanted = () => remoteSize(wrap.clientWidth, wrap.clientHeight, devicePixelRatio || 1, orientation);

  /** «An Fenster anpassen»: entfernte Auflösung folgt der Fenstergrösse. */
  let sizeTimer = 0;
  const requestSize = () => {
    clearTimeout(sizeTimer);
    const id = sid;
    if (mode !== "fit" || !id || !resizable) return;
    const timer = window.setTimeout(async () => {
      if (sid !== id || mode !== "fit") return;
      if (wrap.clientWidth < 100 || wrap.clientHeight < 100) return; // versteckter Tab
      const [w, h] = wanted();
      if (w === canvas.width && h === canvas.height) return;
      if (rdp) return void api.rdpSetSize(id, w, h).catch(() => {}); // Absage kommt als Hinweis
      const ok = await api.vncSetSize(id, w, h).catch(() => undefined);
      if (sid !== id || sizeTimer !== timer || mode !== "fit" || ok === undefined) return;
      resizable = ok;
      if (!resizable) status.textContent = "Der Server kann seine Auflösung nicht anpassen; die Anzeige wird skaliert.";
    }, 300);
    sizeTimer = timer;
  };

  const ro = new ResizeObserver(() => (layout(), requestSize(), applyCursor()));
  ro.observe(wrap);

  const radios = [...ctx.toolbar.querySelectorAll<HTMLInputElement>(`[name=viewMode-${ctx.id}]`)];
  // Kompakte Leiste: dieselbe Auswahl im Menü «…» (Abschnitt «Ansicht»).
  const modeBtns = radios.map((r, i) =>
    toolButton(ICON.desktop, r.parentElement!.textContent!.trim(), () => ((r.checked = true), r.onchange?.(new Event("change"))), { compactOnly: true, section: i ? undefined : "Ansicht" }),
  );
  const markMode = () => radios.forEach((r, i) => ((r.checked = r.value === mode), modeBtns[i].classList.toggle("on", r.checked)));
  for (const r of radios) {
    r.onchange = () => {
      mode = r.value as Mode;
      markMode();
      layout();
      requestSize();
      canvas.focus();
    };
  }
  markMode();

  // ---------- Maus ----------
  const toRemote = (e: MouseEvent) => {
    const b = canvas.getBoundingClientRect();
    const x = Math.round(((e.clientX - b.left) * canvas.width) / b.width);
    const y = Math.round(((e.clientY - b.top) * canvas.height) / b.height);
    return [Math.max(0, Math.min(canvas.width - 1, x)), Math.max(0, Math.min(canvas.height - 1, y))];
  };
  // Browser: 1 links, 2 rechts, 4 Mitte  →  RFB: 1 links, 2 Mitte, 4 rechts (RDP nimmt die Browser-Maske)
  const vncMask = (b: number) => (b & 1) | ((b & 4) >> 1) | ((b & 2) << 1);
  const pointer = (x: number, y: number, buttons: number) => {
    if (!sid) return;
    (rdp ? api.rdpPointer(sid, x, y, buttons) : api.vncPointer(sid, vncMask(buttons), x, y)).catch(() => {});
  };
  let pending: [number, number, number] | null = null;
  const flushPointer = () => {
    if (pending) pointer(...pending);
    pending = null;
  };
  const onPointer = (e: PointerEvent) => {
    e.preventDefault();
    const [x, y] = toRemote(e);
    // Bewegungen pro Bildschirmbild bündeln, Klicks sofort senden.
    const first = pending === null;
    pending = [x, y, e.buttons];
    if (e.type !== "pointermove") flushPointer();
    else if (first) requestAnimationFrame(flushPointer);
  };
  canvas.addEventListener("pointerdown", (e) => (canvas.focus(), canvas.setPointerCapture(e.pointerId), onPointer(e)));
  canvas.addEventListener("pointerup", onPointer);
  canvas.addEventListener("pointercancel", onPointer); // buttons = 0: Taste auf dem Server nicht gedrückt lassen
  canvas.addEventListener("pointermove", onPointer);
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (!sid) return;
      const vertical = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
      const delta = vertical ? e.deltaY : e.deltaX;
      if (rdp) return void api.rdpWheel(sid, vertical, delta < 0 ? 120 : -120).catch(() => {});
      const [x, y] = toRemote(e);
      const m = vncMask(e.buttons);
      const bit = vertical ? (delta < 0 ? 8 : 16) : delta < 0 ? 32 : 64;
      const id = sid;
      api.vncPointer(id, m | bit, x, y).then(() => sid === id ? api.vncPointer(id, m, x, y) : undefined).catch(() => {});
    },
    { passive: false },
  );

  // ---------- Tastatur ----------
  /** Gedrückte Tasten (code → Keysym bei VNC), damit Loslassen und «alles loslassen» stimmen. */
  const down = new Map<string, number>();
  let altGr = false;
  const send = (isDown: boolean, k: Key) => {
    if (!sid) return;
    if (rdp) {
      if (isDown) down.set(k.code, 0);
      else down.delete(k.code);
      return void api.rdpKey(sid, k.code, k.key, isDown, altGr).catch(() => {});
    }
    const sym = isDown ? keysym(k) : down.get(k.code);
    if (sym === undefined) return;
    if (isDown) down.set(k.code, sym);
    else down.delete(k.code);
    api.vncKey(sid, isDown, sym).catch(() => {});
  };
  // Windows meldet AltGr als «Strg links» + «Alt rechts» kurz nacheinander. Strg darum kurz
  // zurückhalten und verwerfen, wenn AltGr folgt. AltGr selbst senden wir nicht: das erzeugte
  // Zeichen (z. B. «@») kommt als eigener Keysym (VNC) bzw. Unicode-Ereignis (RDP).
  const isWindows = navigator.userAgent.includes("Windows");
  let heldCtrl: { key: Key; timer: number } | null = null;
  let swallowedCtrl = false;
  const flushCtrl = () => {
    if (!heldCtrl) return;
    clearTimeout(heldCtrl.timer);
    send(true, heldCtrl.key);
    heldCtrl = null;
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "F11") return; // lokal: Vollbild
    e.preventDefault();
    e.stopPropagation(); // z. B. Strg+K darf nicht zugleich die schnelle Verbindung öffnen
    if (!sid) return;
    // Strg+Alt+Ende = Strg+Alt+Entf drüben (Windows lässt Strg+Alt+Entf nicht abfangen), wie Remotedesktopverbindung.
    if (e.type === "keydown" && e.ctrlKey && e.altKey && e.code === "End") {
      sendKeys.value = "cad";
      sendKeys.dispatchEvent(new Event("change"));
      return;
    }
    const isDown = e.type === "keydown";
    if (e.key === "AltGraph") {
      altGr = isDown;
      if (isDown && heldCtrl) {
        clearTimeout(heldCtrl.timer);
        heldCtrl = null;
        swallowedCtrl = true;
      }
      return;
    }
    if (isWindows && e.code === "ControlLeft" && !down.has("ControlLeft")) {
      if (isDown) {
        if (!heldCtrl && !swallowedCtrl) heldCtrl = { key: { code: e.code, key: e.key }, timer: window.setTimeout(flushCtrl, 30) };
        return;
      }
      if (swallowedCtrl) {
        swallowedCtrl = false;
        return;
      }
      flushCtrl();
    }
    if (isDown) flushCtrl();
    send(isDown, e);
  };
  const releaseAll = () => {
    if (heldCtrl) clearTimeout(heldCtrl.timer);
    heldCtrl = null;
    swallowedCtrl = false;
    altGr = false;
    if (sid && rdp) api.rdpReleaseAll(sid).catch(() => {});
    else for (const sym of down.values()) if (sid) api.vncKey(sid, false, sym).catch(() => {});
    down.clear();
  };

  // Tastenkombinationen, die das lokale System selbst abfängt (physische Tasten).
  const combos: Record<string, string[]> = {
    cad: ["ControlLeft", "AltLeft", "Delete"],
    cse: ["ControlLeft", "ShiftLeft", "Escape"],
    alttab: ["AltLeft", "Tab"],
    altf4: ["AltLeft", "F4"],
    super: ["MetaLeft"],
    print: ["PrintScreen"],
  };
  // Keysyms derselben Tasten für VNC (keysym() braucht key, nicht code).
  const comboKey: Record<string, string> = {
    ControlLeft: "Control", AltLeft: "Alt", ShiftLeft: "Shift", MetaLeft: "Meta",
    Delete: "Delete", Escape: "Escape", Tab: "Tab", F4: "F4", PrintScreen: "PrintScreen",
  };
  const sendKeys = $<HTMLSelectElement>(".send-keys");
  sendKeys.value = "";
  sendKeys.onchange = () => {
    const codes = combos[sendKeys.value] ?? [];
    for (const code of codes) send(true, { code, key: comboKey[code] });
    for (const code of [...codes].reverse()) send(false, { code, key: comboKey[code] });
    sendKeys.value = "";
    canvas.focus();
  };
  canvas.addEventListener("keydown", onKey);
  canvas.addEventListener("keyup", onKey);
  canvas.addEventListener("blur", releaseAll);
  const touch = desktopTouch({ pane: ctx.pane, wrap, canvas, pointer, send, mode: c.touchMode });

  // ---------- Vollbild und Zwischenablage ----------
  const win = getCurrentWindow();
  let isFs = false;
  // Hinweis nur kurz zeigen, nicht dauerhaft über dem Bild.
  let hintTimer = 0;
  const hint = (text: string, ms = 3000) => {
    status.textContent = text;
    clearTimeout(hintTimer);
    hintTimer = window.setTimeout(() => (status.textContent === text || status.textContent === tr(text)) && (status.textContent = ""), ms);
  };
  // Windows-Tastenkombinationen an den Remotecomputer (Einstellung wie in mstsc), nur solange das Bild den Fokus hat.
  // «Aktiv»: Fokus auf dem Bild oder Maus darüber (die Maus darüber gibt dem Bild auch den Fokus).
  let hover = false;
  const imageActive = () => document.activeElement === canvas || hover;
  const hookWanted = () => {
    const k = appSettings().systemKeys;
    return !!sid && ctx.isActive() && imageActive() && document.hasFocus() && (k === "remote" || (k === "fullscreen" && (isFs || !!spanned)));
  };
  // Nur unter macOS und Windows gibt es einen systemweiten Tastatur-Hook.
  const hooks = isMac || isWindows;
  const syncHook = () => { if (hooks) void invoke("kbhook_set", { active: hookWanted() }).catch(() => {}); };
  canvas.addEventListener("focus", syncHook);
  canvas.addEventListener("blur", syncHook);
  canvas.addEventListener("pointerenter", () => {
    hover = true;
    // Nur im aktiven Teil: in der geteilten Ansicht nähme das Darüberfahren sonst der Shell daneben die Tastatur weg.
    if (ctx.isActive() && document.hasFocus() && !document.querySelector("dialog[open]")) canvas.focus({ preventScroll: true });
    syncHook();
  });
  canvas.addEventListener("pointerleave", () => ((hover = false), syncHook()));
  window.addEventListener("blur", syncHook);
  window.addEventListener("focus", syncHook);
  const unlistenPerm = isMac && listen("sesam-hook-permission", () => {
    if (ctx.isActive()) hint("⌘Tab & Co. bleiben vorerst auf dem Mac: Sesam braucht dafür die Freigabe unter Systemeinstellungen › Datenschutz & Sicherheit. Danach erneut ins Remote-Bild klicken.", 12000);
  });
  const unlistenHook = hooks && listen<{ code: string; down: boolean }>("sesam-hook-key", (ev) => {
    if (!imageActive() || !ctx.isActive()) return;
    const { code, down } = ev.payload;
    send(down, { code, key: code.startsWith("Meta") ? "Meta" : code });
  });

  // Verbindungsleiste im Vollbild (wie mstsc): oben mittig, blendet sich nach 2 s aus, erscheint am oberen Rand.
  const bar = document.createElement("div");
  bar.className = "fs-bar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Verbindungsleiste");
  let pinned = false;
  let barTimer = 0;
  const showBar = (ms = 2000) => {
    if (!isFs) return;
    bar.classList.add("show");
    clearTimeout(barTimer);
    if (!pinned) barTimer = window.setTimeout(() => !bar.matches(":hover") && bar.classList.remove("show"), ms);
  };
  const barBtn = (icon: string, label: string, onClick: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.innerHTML = icon;
    b.title = label;
    b.setAttribute("aria-label", label);
    b.onclick = onClick;
    return b;
  };
  const pinBtn = barBtn(ICON.pin, "Leiste fixieren", () => {
    pinned = !pinned;
    pinBtn.classList.toggle("on", pinned);
    pinBtn.setAttribute("aria-pressed", String(pinned));
    showBar();
  });
  const barName = document.createElement("span");
  barName.className = "fs-name";
  barName.textContent = c.name;
  const keysBtn = barBtn(ICON.key, "Tasten senden", async () => {
    const v = await openMenu(keysBtn, [
      { value: "cad", label: "Strg+Alt+Entf" },
      { value: "cse", label: "Strg+Umschalt+Esc" },
      { value: "alttab", label: "Alt+Tab" },
      { value: "altf4", label: "Alt+F4" },
      { value: "super", label: "Windows-Taste" },
      { value: "print", label: "Druck" },
    ]);
    if (v) (sendKeys.value = v), sendKeys.dispatchEvent(new Event("change"));
  });
  const touchBtn = barBtn(ICON.handTap, "Touch-Bedienung", () => void touch.pickMode(touchBtn));
  // Im Vollbild ist die Werkzeugleiste weg: Bildschirmtastatur auch hier, sonst fehlt sie auf dem iPad ganz.
  const oskBtn = barBtn(ICON.keyboard, "Bildschirmtastatur", () => touch.keyboard());
  bar.append(
    pinBtn,
    keysBtn,
    barBtn(ICON.typeClipboard, "Zwischenablage abtippen", () => void typeClipboard()),
    ...(isTouch() ? [oskBtn, touchBtn] : []),
    barName,
    ...(isMobile ? [] : [barBtn(ICON.minimize, "Minimieren", () => void win.minimize())]),
    barBtn(ICON.windowed, isMobile ? "Vollbild beenden" : "Fenstermodus (F11)", () => void toggleFullscreen()),
    barBtn(ICON.disconnect, "Trennen", () => ctx.closeSelf()),
  );
  bar.onmouseleave = () => showBar(800);
  ctx.pane.append(bar);
  wrap.addEventListener("mousemove", (e) => {
    if (isFs && e.clientY < 6) showBar();
  });
  // Touch: Griff oben in der Mitte antippen oder vom oberen Rand nach unten wischen.
  const handle = Object.assign(document.createElement("button"), { type: "button", className: "fs-handle" });
  handle.setAttribute("aria-label", "Verbindungsleiste zeigen");
  handle.onclick = () => showBar(4000);
  ctx.pane.append(handle);
  let edgeY: number | null = null;
  ctx.pane.addEventListener("pointerdown", (e) => (edgeY = isFs && e.pointerType === "touch" && e.clientY - ctx.pane.getBoundingClientRect().top < 28 ? e.clientY : null), true);
  ctx.pane.addEventListener("pointermove", (e) => edgeY !== null && e.clientY - edgeY > 40 && ((edgeY = null), showBar(4000)), true);

  const toggleFullscreen = async () => {
    if (isMobile) {
      // Die Systemleisten folgen der Sitzung über watchSystemBars.
      isFs = !isFs;
      document.getElementById("session")!.classList.toggle("fullscreen", isFs);
      document.body.classList.toggle("immersive", isFs);
      bar.classList.remove("show");
      if (isFs) showBar(3000), hint("Leiste: oben in der Mitte tippen oder vom oberen Rand nach unten wischen.", 5000);
      return;
    }
    const on = !(await win.isFullscreen());
    await win.setFullscreen(on);
    isFs = on;
    document.getElementById("session")!.classList.toggle("fullscreen", on);
    bar.classList.toggle("show", false);
    if (on) {
      showBar();
      hint("F11 beendet das Vollbild.");
      canvas.focus();
    }
    syncHook();
    setTimeout(syncHook, 400); // der Wechsel ins Vollbild nimmt dem Fenster kurz den Fokus
  };
  // «Alle Monitore» (RDP): rahmenloses Fenster über alle Monitore, Server bekommt deren Anordnung.
  let spanned: { pos: PhysicalPosition; size: PhysicalSize; mode: Mode } | null = null;
  const toggleSpan = async () => {
    if (spanned) {
      const prev = spanned;
      spanned = null;
      await win.setAlwaysOnTop(false);
      // Ursprung wiederherstellen: nur macOS hat die Titelleiste des Systems, Windows/Linux zeichnen ihre eigene.
      await win.setDecorations(isMac);
      await win.setSize(prev.size);
      await win.setPosition(prev.pos);
      document.getElementById("session")!.classList.remove("fullscreen");
      mode = prev.mode;
      layout();
      requestSize();
      return;
    }
    if (!sid || !rdp) return;
    const mons = await availableMonitors();
    const prim = (await primaryMonitor()) ?? mons[0];
    if (mons.length < 2) return void (status.textContent = "Es ist nur ein Monitor angeschlossen.");
    spanned = { pos: await win.outerPosition(), size: await win.innerSize(), mode };
    const x0 = Math.min(...mons.map((m) => m.position.x)), y0 = Math.min(...mons.map((m) => m.position.y));
    const x1 = Math.max(...mons.map((m) => m.position.x + m.size.width)), y1 = Math.max(...mons.map((m) => m.position.y + m.size.height));
    await win.setFullscreen(false);
    await win.setDecorations(false);
    await win.setPosition(new PhysicalPosition(x0, y0));
    await win.setSize(new PhysicalSize(x1 - x0, y1 - y0));
    await win.setAlwaysOnTop(true);
    document.getElementById("session")!.classList.add("fullscreen");
    mode = "scale"; // entfernte Fläche = Vereinigung der Monitore, also deckungsgleich
    layout();
    api.rdpSetMonitors(sid, mons.map((m) => ({
      left: m.position.x,
      top: m.position.y,
      width: m.size.width,
      height: m.size.height,
      primary: m.name === prim.name && m.position.x === prim.position.x && m.position.y === prim.position.y,
    }))).catch((e) => (status.textContent = String(e)));
    hint("F11 beendet «Alle Monitore».");
    canvas.focus();
    syncHook();
  };

  const onF11 = (e: KeyboardEvent) => {
    if (e.key === "F11" && ctx.isActive()) {
      e.preventDefault();
      if (spanned) toggleSpan();
      else toggleFullscreen();
    }
  };
  window.addEventListener("keydown", onF11);

  // Zwischenablage als Tastatureingabe (für Anmeldebildschirme und Konsolen ohne Zwischenablage).
  const typeClipboard = async () => {
    const id = sid;
    if (!id) return;
    const text = (await api.clipRead().catch(() => "")).replace(/\r\n/g, "\n");
    if (sid !== id) return;
    if (!text) return void (status.textContent = "Die Zwischenablage ist leer.");
    if (text.length > 200 && !(await ask("Langen Text abtippen?", `${text.length} Zeichen werden als Tastendrücke gesendet. Das dauert etwa ${Math.ceil((text.length * 15) / 1000)} Sekunden.`, "Abtippen"))) return;
    if (sid !== id) return;
    canvas.focus();
    for (const ch of text) {
      if (sid !== id) break;
      const k: Key = ch === "\n" ? { code: "Enter", key: "Enter" } : ch === "\t" ? { code: "Tab", key: "Tab" } : { code: "", key: ch };
      send(true, k);
      send(false, k);
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  // Bildschirmfoto als PNG speichern.
  const screenshot = async () => {
    if (!canvas.width) return;
    const path = await saveDialog({ title: tr("Bildschirmfoto speichern"), defaultPath: `${c.name} ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.png`, filters: [{ name: "PNG", extensions: ["png"] }] });
    if (!path) return;
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (!blob) return;
    await invoke("save_bytes", { path, data: Array.from(new Uint8Array(await blob.arrayBuffer())) })
      .then(() => (status.textContent = `Gespeichert: ${path}`))
      .catch((e) => (status.textContent = String(e)));
  };

  const orientBtn = toolButton(ICON.desktop, "Hochformat", () => {
    orientation = orientation === "portrait" ? "landscape" : "portrait";
    orientBtn.classList.toggle("on", orientation === "portrait");
    orientBtn.setAttribute("aria-label", orientation === "portrait" ? "Querformat" : "Hochformat");
    requestSize();
  }, { secondary: true });
  orientBtn.classList.toggle("on", orientation === "portrait");
  const spanBtn = toolButton(ICON.span, "Alle Monitore", () => toggleSpan(), { shortcut: "nur RDP", secondary: true });
  spanBtn.hidden = !rdp;
  const ack = (id: string) => void api.desktopAck(id).catch(() => {});
  let stats: ReturnType<typeof desktopFrames>;
  let rate: { fps: number; mb: number } | null = null;
  let latency: number | null = null, lastProbe = -Infinity;
  // Leise Signalbalken in der Leiste; Klick zeigt die Zahlen in einem Popover (bleibt offen und aktualisiert sich).
  const quality = Object.assign(document.createElement("button"), { type: "button", className: "tool quality-btn compactable" });
  quality.setAttribute("aria-label", "Verbindungsqualität");
  quality.setAttribute("aria-expanded", "false");
  const bars = (n: number) =>
    `<svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<rect x="${i * 4 + 1}" y="${10 - i * 3}" width="2.5" height="${4 + i * 3}" rx="1" fill="currentColor" opacity="${i < n ? 1 : 0.25}"/>`).join("")}</svg>`;
  quality.innerHTML = bars(0);
  const pop = Object.assign(document.createElement("div"), { className: "quality-pop", hidden: true });
  pop.setAttribute("role", "status");
  const row = (k: string, v: string) => `<div><span>${k}</span><b>${v}</b></div>`;
  const showStats = () => {
    if (pop.hidden) return;
    const mb = rate?.mb;
    pop.innerHTML =
      `<h4>Verbindung (${rdp ? "RDP" : "VNC"})</h4>` +
      row("Erstes Bild nach", stats.firstMs === null ? "—" : `${stats.firstMs} ms`) +
      row("Bildaktualisierungen/s", rate ? String(rate.fps) : "—") +
      row("Bilddaten (entpackt)", mb === undefined ? "—" : mb < 1 ? `${Math.round(mb * 1000)} KB/s` : `${mb.toFixed(1)} MB/s`) +
      (latency != null ? row("Latenz (Verbindungsaufbau)", `${latency} ms`) : "");
    // Eine eigene TCP-Verbindung nur bei offenem Popover, höchstens alle
    // 30 s. Ihre Wartezeit darf die Messung der Bildrate nicht verschieben.
    const id = sid;
    if (!id || stats.firstMs === null || c.id.startsWith("quick") || performance.now() - lastProbe < 30000 || !appSettings().onlineProbe) return;
    lastProbe = performance.now();
    api.connReach(c.id).then((ms) => {
      if (id === sid) latency = ms;
    }).catch(() => {});
  };
  quality.onclick = (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
    quality.setAttribute("aria-expanded", String(!pop.hidden));
    if (!pop.hidden) {
      showStats();
      const r = (quality.getClientRects().length ? quality : ctx.toolbar.querySelector<HTMLElement>("[data-tool='Weitere Aktionen']") ?? quality).getBoundingClientRect();
      Object.assign(pop.style, { top: `${r.bottom + 6}px`, left: `${Math.max(8, r.right - 220)}px` });
    }
  };
  const closePop = () => ((pop.hidden = true), quality.setAttribute("aria-expanded", "false"));
  const onOutsidePop = (e: PointerEvent) => !pop.hidden && !pop.contains(e.target as Node) && e.target !== quality && closePop();
  addEventListener("pointerdown", onOutsidePop);
  document.body.append(pop);
  const strength = (fps: number) => fps >= 24 ? 4 : fps >= 12 ? 3 : fps >= 4 ? 2 : fps > 0 ? 1 : 0;
  const qTimer = window.setInterval(() => {
    if (!sid) return;
    const sample = stats.sample();
    if (!sample || !ctx.isActive()) return;
    const { fps } = sample;
    if (strength(rate?.fps ?? 0) !== strength(fps)) quality.innerHTML = bars(strength(fps));
    if (rate?.fps !== fps) quality.title = `Verbindungsqualität: ${fps} Bilder/s`;
    rate = sample;
    showStats();
  }, 2000);
  ctx.toolbar.prepend(quality, orientBtn, toolSep());
  ctx.toolbar.append(
    ...touch.buttons,
    toolButton(ICON.typeClipboard, "Zwischenablage abtippen", typeClipboard, { secondary: true }),
    toolButton(ICON.screenshot, "Bildschirmfoto", screenshot, { secondary: true }),
    ...modeBtns,
    toolSep(),
    spanBtn,
    toolButton(ICON.fullscreen, "Vollbild", toggleFullscreen, { shortcut: "F11" }),
    toolSep(),
    toolButton(ICON.disconnect, "Trennen", () => ctx.closeSelf(), { text: true }),
  );
  // RDP gleicht die Zwischenablage selbst ab (cliprdr); nur VNC braucht den Anstoss beim Fokussieren.
  // Beim Verbindungsaufbau melden sowohl canvas.focus() als auch connect() den Fokus.
  let clipboardQueued = false;
  const syncClipboard = () => {
    const id = sid;
    if (clipboardQueued || !id || rdp || !c.sharedClipboard || !ctx.isActive()) return;
    clipboardQueued = true;
    queueMicrotask(() => {
      clipboardQueued = false;
      if (id === sid && ctx.isActive()) api.vncClipboardSync(id).catch(() => {});
    });
  };
  window.addEventListener("focus", syncClipboard);
  canvas.addEventListener("focus", syncClipboard);

  // Dateien aus Explorer/Finder (iPad: aus «Dateien») auf den Desktop ziehen = hochladen.
  const dropPaths = (paths: string[]) => {
    status.textContent = "Übertrage …";
    // Ohne SSH bei dieser Verbindung: dasselbe Gerät über einen Eintrag mit SSH (Ein Gerät, drei Türen).
    invoke<string>("drop_files", { id: c.sshPort ? c.id : (sameHost(c, "shell")?.id ?? c.id), files: paths })
      .then((m) => (status.textContent = m))
      .catch((e) => (status.textContent = String(e)));
  };
  dropFiles(wrap, () => ctx.isActive() && !!sid, dropPaths);
  const unlistenDrop = getCurrentWebview().onDragDropEvent((ev) => {
    if (!ctx.isActive() || !sid) return;
    wrap.classList.toggle("drop", ev.payload.type === "over");
    if (ev.payload.type === "drop") {
      wrap.classList.remove("drop");
      dropPaths(ev.payload.paths);
    }
    if (ev.payload.type === "leave") wrap.classList.remove("drop");
  });

  let handedOff = false;
  let disposed = false;
  let generation = 0;
  let imageTimer = 0;
  const closeSession = (id: string) => void (rdp ? api.rdpClose(id) : api.vncClose(id)).catch(() => {});
  // Auch nach einem Abbruch durch den Server die Sitzung im Backend freigeben
  // (Kanal, SSH-Tunnel, Zwischenablage). Ein ausstehendes Öffnen kann später antworten.
  const endSession = () => {
    generation++;
    feed.close();
    closePop();
    cancelAnimationFrame(refreshFrame);
    refreshFrame = 0;
    clearTimeout(sizeTimer);
    clearTimeout(imageTimer);
    clearTimeout(hintTimer);
    pending = null;
    touch.hide();
    releaseAll();
    if (sid) closeSession(sid);
    sid = null;
  };
  const close = () => {
    if (disposed) return;
    disposed = true;
    document.removeEventListener("visibilitychange", refresh);
    canvas.removeEventListener("contextrestored", refresh);
    unlistenResume?.then((u) => u());
    unlistenDrop.then((u) => u());
    if (handedOff) sid = null; // läuft im anderen Fenster weiter
    if (sid) void saveDesktopThumb(c, canvas);
    endSession();
    ro.disconnect();
    touch.dispose();
    window.removeEventListener("keydown", onF11);
    window.removeEventListener("focus", syncClipboard);
    window.removeEventListener("blur", syncHook);
    window.removeEventListener("focus", syncHook);
    if (unlistenHook) unlistenHook.then((u) => u());
    if (unlistenPerm) unlistenPerm.then((u) => u());
    if (hooks) invoke("kbhook_set", { active: false }).catch(() => {});
    clearTimeout(barTimer);
    clearInterval(qTimer);
    removeEventListener("pointerdown", onOutsidePop);
    pop.remove();
    if (spanned) toggleSpan();
    if (isMobile) document.body.classList.remove("immersive");
    else win.setFullscreen(false);
    document.getElementById("session")!.classList.remove("fullscreen");
  };

  // ---------- Bild vom Server ----------
  // Bilddaten ohne Kopie: `v` kann ein Ausschnitt eines grösseren Puffers sein, darum alles relativ zu `o`.
  const decoder = new TextDecoder();
  const readText = (v: DataView) => decoder.decode(new Uint8Array(v.buffer, v.byteOffset + 1, v.byteLength - 1));
  const feed = desktopFeed((message) => {
    const v = asDataView(message);
    const buf = v.buffer as ArrayBuffer, o = v.byteOffset;
    switch (v.getUint8(0)) {
      case 7: {
        // Ein Bild: alle geänderten Rechtecke, danach bestätigen, damit das nächste kommt.
        const n = v.getUint16(1);
        for (let i = 0, at = 3; i < n; i++) {
          const x = v.getUint16(at), y = v.getUint16(at + 2), w = v.getUint16(at + 4), h = v.getUint16(at + 6);
          g.putImageData(new ImageData(new Uint8ClampedArray(buf, o + at + 8, w * h * 4), w, h), x, y);
          at += 8 + w * h * 4;
        }
        const first = stats.firstMs === null;
        stats.drawn(sid, v.byteLength - 3 - n * 8);
        if (first && n) {
          clearTimeout(imageTimer);
          if (status.textContent?.startsWith(NO_IMAGE) || status.textContent?.startsWith(tr(NO_IMAGE))) status.textContent = "";
          showStats();
        }
        break;
      }
      case 1: {
        // Dieselbe Grösse beim Fortsetzen: kein Löschen und kein neuer Layoutdurchlauf.
        // Änderungen der Anzeigefläche erfasst der ResizeObserver unabhängig davon.
        const w = v.getUint16(1), h = v.getUint16(3);
        if (canvas.width === w && canvas.height === h && !canvas.style.visibility) break;
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        canvas.style.visibility = "";
        layout();
        break;
      }
      case 3: {
        const reason = readText(v);
        status.textContent = /^Verbindung /.test(reason) ? reason : `Verbindung beendet: ${reason}`;
        endSession();
        ctx.setState("closed");
        break;
      }
      case 5:
        status.textContent = readText(v);
        break;
      case 6: {
        const [hx, hy, w, h] = [v.getUint16(1), v.getUint16(3), v.getUint16(5), v.getUint16(7)];
        if (!w || !h) {
          // 0×0: unsichtbar; mit hx = 1 der Standardzeiger (RDP).
          lastCursor = null;
          const shape = hx === 1 ? "default" : "none";
          canvas.style.cursor = shape;
          touch.setCursor(shape);
          break;
        }
        lastCursor = { hx, hy, w, h, px: new Uint8ClampedArray(buf, o + 9, w * h * 4).slice() };
        applyCursor();
        break;
      }
    }
  });

  // WebKit und das native Fenster können dieselbe Rückkehr melden. Erst im
  // sichtbaren Fenster und höchstens einmal pro Bild einen neuen Kanal anfordern.
  let refreshFrame = 0;
  const refresh = () => {
    const id = sid;
    if (!id || refreshFrame || document.visibilityState !== "visible") return;
    refreshFrame = requestAnimationFrame(() => {
      refreshFrame = 0;
      if (sid !== id || document.visibilityState !== "visible") return;
      void feed.refresh((channel) => api.desktopAttach(id, channel, true)).catch((e) => {
        if (sid === id) hint(String(e));
      });
    });
  };
  if (isMobile) document.addEventListener("visibilitychange", refresh);
  const unlistenResume = isMobile ? win.listen(TauriEvent.WINDOW_RESUMED, refresh) : null;
  canvas.addEventListener("contextrestored", refresh);

  /** Verständlicher Hinweis mitten in der Fläche: Überschrift, kurze Erklärung, Schritte, Hilfe. */
  const showHint = (h: Hint) => {
    const box = document.createElement("div");
    box.className = "conn-hint";
    box.setAttribute("role", "alert");
    const ol = document.createElement("ol");
    ol.append(...h.steps.map((s) => Object.assign(document.createElement("li"), { textContent: s })));
    box.append(Object.assign(document.createElement("h3"), { textContent: h.title }), Object.assign(document.createElement("p"), { textContent: h.text }), ol);
    if (h.help) {
      const more = Object.assign(document.createElement("button"), { type: "button", textContent: "Mehr erfahren" });
      more.onclick = () => openHelp(h.help!);
      box.append(more);
    }
    status.textContent = "";
    wrap.append(box);
  };
  // Kommt nach dem Verbinden kein Bild, das sagen statt eine schwarze Fläche zu zeigen.
  const NO_IMAGE = "Der Server sendet noch kein Bild.";
  const watchImage = () => {
    imageTimer = window.setTimeout(() => {
      if (stats.firstMs === null && sid) status.textContent = `${NO_IMAGE} ${c.os === "ubuntu" || c.os === "linux" ? "Ist die Sitzung gesperrt oder der Bildschirm aus? " : ""}Sonst trennen und neu verbinden; Details stehen im Protokoll (sesam.log).`;
    }, 5000);
  };
  const openSession = async (trust: string | null, remember: boolean) => {
    const at = ctx.extra?.attach;
    if (at) {
      // Laufende Sitzung aus einem anderen Fenster: letztes Bild zeigen, dann weiter mit neuen Rechtecken.
      const s = at.state as { w: number; h: number; img: string } | undefined;
      if (s) {
        [canvas.width, canvas.height] = [s.w, s.h];
        canvas.style.visibility = "";
        layout();
        const im = new Image();
        const attempt = generation;
        im.onload = () => { if (attempt === generation) g.drawImage(im, 0, 0); };
        im.src = s.img;
      }
      await api.desktopAttach(at.sid, feed.open());
      handoffDone(at.token);
      return at.sid;
    }
    if (!rdp) return api.vncOpen(c.id, trust, remember, feed.open());
    const [w, h] = mode === "fit" && wrap.clientWidth >= 100 ? wanted() : orientation === "portrait" ? [1080, 1920] : [1920, 1080];
    return api.rdpOpen(c.id, trust, remember, Math.max(w, 640), Math.max(h, 480), feed.open());
  };

  const connect = async () => {
    const attempt = generation;
    let remember = true;
    let trust: string | null = null;
    for (;;) {
      let id: string;
      stats = desktopFrames(ack);
      try {
        id = await openSession(trust, remember);
      } catch (e) {
        if (attempt !== generation) return;
        feed.close();
        const msg = String(e);
        const changed = msg.startsWith(CERT_CHANGED);
        if (trust === null && (changed || msg.startsWith(CERT_UNKNOWN))) {
          const fp = msg.slice((changed ? CERT_CHANGED : CERT_UNKNOWN).length);
          const port = rdp ? c.rdpPort : c.vncPort;
          const choice = await choose(
            changed ? "Zertifikat hat sich geändert" : "Unbekanntes Zertifikat",
            changed
              ? `Das Zertifikat von ${c.address}:${port} ist nicht mehr dasselbe wie beim letzten Mal. Das kann ein Angriff sein. Nur fortfahren, wenn das Zertifikat auf dem Server erneuert wurde.`
              : `${c.address}:${port} nutzt ein eigenes Zertifikat. Vergleiche den Fingerabdruck mit dem Server${rdp && (c.os === "ubuntu" || c.os === "linux") ? " (z. B. Übersicht des Setup-Scripts oder grdctl)" : ""}, bevor du ihm vertraust.`,
            `SHA-256\n${fp.replace(/^SHA256:/, "").toLowerCase()}`,
            changed ? "Neuem Zertifikat vertrauen" : "Vertrauen und verbinden",
            "Nur dieses Mal verbinden",
          );
          if (attempt !== generation) return;
          if (choice) {
            trust = fp;
            remember = choice === "ok";
            continue;
          }
          status.textContent = "Verbindung abgebrochen: Zertifikat nicht bestätigt.";
        } else {
          const h = localNetworkHint(msg, c.address) ?? vncAuthHint(msg) ?? rejectedHint(msg, c);
          if (h) showHint(h);
          else status.textContent = `Keine Verbindung: ${explainRdpError(msg, c)}`;
        }
        ctx.setState("closed");
        return;
      }
      // Die Schlussmeldung kann noch vor der Sitzungs-ID eintreffen.
      if (attempt !== generation) return closeSession(id);
      sid = id;
      stats.connected(id);
      resizable = true;
      status.textContent = "";
      if (stats.firstMs === null) watchImage();
      ctx.setState("connected");
      if (ctx.isActive()) canvas.focus();
      syncClipboard();
      requestSize();
      break;
    }
  };
  void connect();

  return {
    close,
    reconnect() {
      if (disposed) return;
      endSession();
      quality.innerHTML = bars(0);
      quality.title = "";
      rate = null;
      latency = null;
      lastProbe = -Infinity;
      for (const h of wrap.querySelectorAll(".conn-hint")) h.remove();
      status.textContent = "";
      void connect();
    },
    autoReconnect: !rdp, // RDP verbindet im Backend selbst wieder
    handoff: () => (sid ? { sid, state: { w: canvas.width, h: canvas.height, img: canvas.toDataURL("image/jpeg", 0.85) } } : null),
    release: () => ((handedOff = true), close()),
    onShow: () => requestAnimationFrame(() => (layout(), requestSize(), canvas.focus())),
    onHide: () => (closePop(), touch.hide(), releaseAll()),
  };
}
