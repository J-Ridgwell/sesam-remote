/** Sitzungen als Tabs. «Bibliothek» und «Minimieren» lassen sie im Hintergrund weiterlaufen; erst «Trennen» beendet sie. */
import { tr } from "./i18n";
import { desktopProtocol, filesProtocol, type Connection, type Workspace } from "./api";
import type { Command } from "./palette";
import { ICON, onApple } from "./icons";
import { openMenu, setFallbackAnchor } from "./menu";
import { ask, askText, choose, tell } from "./ui";
import { GROUP_COLORS, colorMenu, dotSvg, groupDot } from "./groups";
import { emit, emitTo, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isMobile, keyLabel } from "./titlebar";
import { localProfile, openTerminal } from "./terminal";
import { osIcon } from "./thumbs";

/** Dieses Fenster zeigt abgekoppelte Sitzungen (ohne Bibliothek). */
export const detachToken: string = (window as unknown as { __SESAM_DETACH__?: string }).__SESAM_DETACH__ ?? new URLSearchParams(location.search).get("detach") ?? "";
export const detachedWindow = detachToken !== "";

export type Kind = "desktop" | "shell" | "files";

export interface TabCtx {
  id: string;
  conn: Connection;
  /** Inhalt des Tabs. */
  pane: HTMLElement;
  /** Werkzeugleiste des Tabs (nur sichtbar, wenn aktiv). */
  toolbar: HTMLElement;
  status: HTMLElement;
  setSub(text: string): void;
  isActive(): boolean;
  /** Statuspunkt im Tab und in der Bibliothek. */
  setState(s: "connecting" | "connected" | "closed"): void;
  /** Weitere Shell usw. als neuen Tab öffnen. */
  openTab(kind: Kind, fresh?: boolean): void;
  /** Nummer unter den offenen Tabs derselben Verbindung und Art (für gehaltene Shells). */
  slot(): number;
  /** Zusatzangaben beim Öffnen, z. B. ein Befehl, den die Shell nach dem Verbinden tippt,
   *  oder eine laufende Sitzung aus einem anderen Fenster (`attach`). */
  extra?: { command?: string; attach?: Attach; typed?: string };
  closeSelf(): void;
}

export interface TabHandle {
  close(): void;
  onShow?(): void;
  onHide?(): void;
  /** Grund, warum Schliessen nachfragen soll (z. B. laufende Übertragungen). */
  busy?(): string | null;
  /** Für die Übergabe an ein anderes Fenster: Sitzungs-ID und Zustand (Bild, Text …); null = nicht möglich. */
  handoff?(): { sid: string; state?: unknown } | null;
  /** Nach erfolgreicher Übergabe: Oberfläche aufräumen, ohne die Verbindung zu trennen. */
  release?(): void;
  /** Nach einem Unterbruch im selben Tab neu verbinden (Inhalt bleibt stehen). */
  reconnect?(): void;
  /** Nach einem Abbruch selbst wieder verbinden (RDP macht das schon im Backend). */
  autoReconnect?: boolean;
}

/** Übernahme einer laufenden Sitzung; nach dem Anhängen meldet der Tab `sesam:handoff-done` mit `token`. */
export interface Attach {
  token: string;
  sid: string;
  state?: unknown;
}

type Factory = (ctx: TabCtx) => TabHandle;

interface Tab {
  ctx: TabCtx;
  kind: Kind;
  handle: TabHandle;
  tabEl: HTMLElement;
  state: "connecting" | "connected" | "closed";
  sub: string;
  /** Aus der Tab-Leiste genommen, läuft weiter; zurück über «Aktive Sitzungen». */
  minimized: boolean;
  /** Eigener Name, Farbe (Schlüssel aus GROUP_COLORS), Symbol (Schlüssel aus TAB_ICONS); leer = automatisch. */
  name: string;
  color: string;
  icon: string;
  group?: TabGroup;
  /** Nummer unter den offenen Tabs derselben Verbindung und Art (0, 1, 2 …): eigener Speicherplatz für Name, Farbe, Gruppe. */
  slot: number;
}

/** Tab-Gruppe; ihre Tabs stehen in `tabs` immer direkt hintereinander. */
interface TabGroup {
  name: string;
  color: string;
  collapsed: boolean;
  el: HTMLButtonElement;
}

/** Wählbare Tab-Symbole («Standard» = Symbol der Art). */
/** Alle Einträge gleich gross (16 px), auch die Betriebssystem-Logos (die sind für Vorschaubilder 40 px). */
const small = (svg: string) => svg.replace(/width="\d+" height="\d+"/, 'width="16" height="16"');
const TAB_ICONS: Record<string, { label: string; svg: string }> = {
  "": { label: "Standard", svg: "" },
  desktop: { label: "Desktop", svg: ICON.desktop },
  shell: { label: "Shell", svg: ICON.shell },
  folder: { label: "Ordner", svg: ICON.folder },
  globe: { label: "Netz", svg: ICON.globe },
  keyboard: { label: "Tastatur", svg: ICON.keyboard },
  quick: { label: "Blitz", svg: ICON.quick },
  osWindows: { label: "Windows", svg: small(ICON.osWindows) },
  osMac: { label: "macOS", svg: small(ICON.osMac) },
  osLinux: { label: "Linux", svg: small(ICON.osLinux) },
  osPi: { label: "Raspberry Pi", svg: small(ICON.osPi) },
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tabs: Tab[] = [];
let active: Tab | null = null;
let factories: Record<Kind, Factory>;
let onLibrary: () => void = () => {};
let seq = 0;

const kindLabel: Record<Kind, string> = { desktop: "Desktop", shell: "Shell", files: tr("Dateien") };
const kindIcon: Record<Kind, string> = { desktop: ICON.desktop, shell: ICON.shell, files: ICON.folder };
// Fallbacks: künftige Arten (z. B. lokales Terminal) ohne Eintrag oben funktionieren trotzdem.
const kindName = (k: Kind) => kindLabel[k] ?? k;
const kindSvg = (k: Kind) => kindIcon[k] ?? ICON.shell;
const tabTitle = (t: Tab) => t.name || `${t.ctx.conn.name} · ${kindName(t.kind)}`;
/** Standardsymbol: Shells zeigen das System der Gegenseite (Ubuntu, Windows, Raspberry Pi …), lokale Terminals ihr Profil,
 *  damit man auf einen Blick sieht, was für eine Shell in welchem Tab läuft. */
const defaultSvg = (conn: Connection, kind: Kind) => {
  if (kind !== "shell") return kindSvg(kind);
  const p = localProfile(conn);
  if (p) return p.icon === "windows" ? small(ICON.osWindows) : p.icon === "linux" ? small(ICON.osLinux) : navigator.userAgent.includes("Mac") ? small(ICON.osMac) : ICON.shell;
  return osIcon(conn.os) || ICON.shell;
};
const tabSvg = (t: Tab) => TAB_ICONS[t.icon]?.svg || defaultSvg(t.ctx.conn, t.kind);
const colorCss = (c: string | undefined) => (c && GROUP_COLORS[c]?.css) || "";
const isMenuKey = (e: KeyboardEvent) => e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
const liveGroups = () => [...new Set(tabs.map((t) => t.group).filter((g): g is TabGroup => !!g))];
const lastIndex = <T>(a: T[], f: (x: T) => boolean) => {
  for (let i = a.length - 1; i >= 0; i--) if (f(a[i]!)) return i;
  return -1;
};

// ---------- Gespeicherte Tab-Angaben (localStorage «sesam.tabs») ----------
// Schlüssel: Verbindungs-ID + Art. Nur Name, Farbe, Symbol und Gruppe; keine Zugangsdaten, keine Sitzungs-IDs.
// Mehrere Tabs derselben Verbindung und Art: der erste nutzt den Schlüssel ohne Zusatz, weitere «#1», «#2» … (Reihenfolge beim Öffnen).
interface Saved { name?: string; color?: string; icon?: string; group?: string }
const STORE = "sesam.tabs";
const str = (v: unknown) => (typeof v === "string" ? v : "");
const saved: { tabs: Record<string, Saved>; groups: Record<string, { color: string; collapsed: boolean }> } = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) ?? "null");
    if (v && typeof v.tabs === "object" && typeof v.groups === "object") return v;
  } catch {}
  return { tabs: {}, groups: {} };
})();
const slotKey = (base: string, slot: number) => (slot ? `${base}#${slot}` : base);
const savedKey = (t: Tab) => slotKey(`${t.ctx.conn.id}|${t.kind}`, t.slot);

/** Angaben der geänderten Tabs und aller Gruppen sichern. */
function remember(...changed: Tab[]) {
  for (const t of changed) {
    const e: Saved = { name: t.name || undefined, color: t.color || undefined, icon: t.icon || undefined, group: t.group?.name };
    if (Object.values(e).some(Boolean)) saved.tabs[savedKey(t)] = e;
    else delete saved.tabs[savedKey(t)];
  }
  for (const g of liveGroups()) saved.groups[g.name] = { color: g.color, collapsed: g.collapsed };
  for (const n of Object.keys(saved.groups)) if (!Object.values(saved.tabs).some((e) => e.group === n)) delete saved.groups[n];
  try {
    localStorage.setItem(STORE, JSON.stringify(saved));
  } catch {}
}

export function initTabs(f: Record<Kind, Factory>, library: () => void) {
  factories = f;
  onLibrary = library;
  $("session-back").onclick = showLibrary;
  const sb = $("split-btn");
  sb.innerHTML = ICON.splitRight;
  sb.onclick = () => void splitButtonClick(sb);
  // Eine Leiste statt zwei: Werkzeuge des aktiven Tabs rechts in der Tab-Leiste, mehr Platz fürs Remote-Bild.
  // Titel und Unterzeile (Adresse, Temperatur …) stehen im Tooltip des Tabs.
  // Schmale Fenster: wieder zwei Leisten, damit Tabs und Werkzeuge Platz haben.
  // Kompakt (iPad, schmales Fenster): nur die häufigen Knöpfe, der Rest im Menü «…».
  const wide = matchMedia("(min-width: 1000px)");
  const roomy = matchMedia("(min-width: 1280px)");
  // Touch: eine Leiste ab 600 px Breite (iPhone quer, iPad); iPhone hochkant und iPhone Duo (zu quer, offen hochkant) haben zwei
  const mid = matchMedia("(min-width: 600px)");
  const place = () => {
    const one = wide.matches || (isMobile && mid.matches);
    document.body.classList.toggle("one-bar", one);
    document.body.classList.toggle("compact", isMobile || !roomy.matches);
    if (one) document.querySelector(".session-bar")!.insertBefore($("session-toolbar"), $("split-btn"));
    else document.querySelector(".session-head")!.append($("session-toolbar"));
  };
  mid.addEventListener("change", place);
  wide.addEventListener("change", place);
  addEventListener("sesam:phone", place);
  roomy.addEventListener("change", place);
  place();
}

export const hasTabs = () => tabs.length > 0;
/** Sitzung, die gerade zu sehen ist (nicht die Bibliothek), z. B. für die Hilfe zur Lage. */
export const visibleSession = () => (active && !$("session").hidden ? { conn: active.ctx.conn, kind: active.kind } : null);

/** Tab öffnen oder vorhandenen gleicher Art zeigen (`fresh` erzwingt einen neuen, z. B. weitere Shell). */
// ---------- Statusmeldungen ----------
// Hinweise verschwinden nach 6 s selbst; Fehler bleiben, bis man sie anklickt (oder ein neuer Text kommt).
const STICKY = /^(Server ohne SFTP|Keine Verbindung|Verbindung (beendet|abgebrochen|getrennt)|Fehler|Nicht |Der Server sendet noch kein Bild)/;
function autoHide(el: HTMLElement) {
  let timer = 0;
  const check = () => {
    clearTimeout(timer);
    const t = el.textContent?.trim() ?? "";
    // Übersetzte Meldungen am deutschen Original erkennen (data-de, nur wenn es zum angezeigten Text gehört),
    // sonst verschwänden Fehler auf Englisch nach 6 s.
    const de = el.dataset.de;
    el.classList.toggle("sticky", !!t && STICKY.test(de !== undefined && tr(de) === t ? de : t));
    el.title = el.classList.contains("sticky") ? "Klicken zum Schliessen" : "";
    if (t && !el.classList.contains("sticky")) timer = window.setTimeout(() => (el.textContent === t || el.textContent === tr(t)) && (el.textContent = ""), 6000);
  };
  new MutationObserver(check).observe(el, { childList: true, characterData: true, subtree: true });
  el.addEventListener("click", () => el.classList.contains("sticky") && (el.textContent = ""));
}

// ---------- Derselbe Rechner: Desktop, Shell, Dateien ----------
let library: () => Connection[] = () => [];
/** Bibliothek für `sameHost` (main.ts). */
export const setLibrary = (f: () => Connection[]) => (library = f);
const KIND_LABEL: Record<Kind, string> = { desktop: "Desktop", shell: "Shell", files: "Dateien" };

/** Verbindung für `kind` zum selben Rechner: diese, wenn sie es kann, sonst ein Eintrag der Bibliothek mit derselben Adresse. */
export function sameHost(conn: Connection, kind: Kind, all: Connection[] = library()): Connection | null {
  if (conn.id.startsWith("local:")) return null;
  const can = (c: Connection) => (kind === "desktop" ? !!desktopProtocol(c) : kind === "files" ? !!filesProtocol(c) : !!c.sshPort);
  if (can(conn)) return conn;
  const host = conn.address.trim().toLowerCase();
  return all.find((c) => c.id !== conn.id && c.address.trim().toLowerCase() === host && can(c)) ?? null;
}

/** «Alle Tabs»: jede offene Sitzung, auch minimierte und eingeklappte, durchsuchbar. */
export function tabCommands(): Command[] {
  return tabs.map((t) => ({
    label: tabTitle(t),
    hint: [t.group?.name, t.minimized ? "minimiert" : t === active ? "aktiv" : "", t.state === "closed" ? "getrennt" : ""].filter(Boolean).join(" · ") || t.ctx.conn.address,
    keywords: `${t.ctx.conn.name} ${t.ctx.conn.address} ${KIND_LABEL[t.kind]}`,
    run: () => (showSession(), activate(t)),
  }));
}

/** Offene Tabs (ohne minimierte) als Arbeitsbereich; null = keine Tabs. Schnelle Verbindungen gehören nicht dazu. */
export function snapshotTabs(name: string): Workspace | null {
  const list = tabs.filter((t) => !t.minimized && !t.ctx.conn.id.startsWith("quick-"));
  if (!list.length) return null;
  const at = (t: Tab | null | undefined) => (t ? list.indexOf(t) : -1);
  const sp = split && at(split.a) >= 0 && at(split.b) >= 0 ? { a: at(split.a), b: at(split.b), dir: split.dir, ratio: split.ratio } : null;
  return { name, tabs: list.map((t) => ({ conn: t.ctx.conn.id, kind: t.kind })), split: sp, active: Math.max(0, at(active)) };
}

/** Arbeitsbereich öffnen: fehlende Tabs dazu (offene werden wiederverwendet), Teilung und aktiver Tab wie gesichert.
 *  Liefert die Namen der Verbindungen, die es nicht mehr gibt. */
export async function openWorkspace(ws: Workspace, find: (id: string) => Connection | undefined): Promise<string[]> {
  const missing: string[] = [];
  const opened: (Tab | null)[] = [];
  const used = new Set<Tab>();
  for (const it of ws.tabs) {
    // Lokales Terminal: Profil neu starten (Pseudo-Verbindung gibt es nur, solange es offen ist).
    if (it.conn.startsWith("local:")) {
      await openTerminal(it.conn.slice(6));
    } else {
      const c = find(it.conn);
      if (!c) {
        missing.push(it.conn);
        opened.push(null);
        continue;
      }
      // Zweimal dieselbe Verbindung und Art: der zweite Tab ist ein neuer.
      const open = tabs.find((t) => t.ctx.conn.id === c.id && t.kind === it.kind && t.state !== "closed" && !used.has(t));
      if (open) activate(open);
      else openTab(c, it.kind, true);
    }
    opened.push(active && !used.has(active) ? active : null);
    if (active) used.add(active);
  }
  const a = ws.split && opened[ws.split.a];
  const b = ws.split && opened[ws.split.b];
  if (ws.split && a && b && a !== b) {
    split = { a, b, dir: ws.split.dir, ratio: clampRatio(ws.split.ratio) };
    a.minimized = b.minimized = false;
  }
  const act = opened[ws.active] ?? opened.find(Boolean);
  if (act) (showSession(), activate(act));
  return missing;
}

/** Befehlspalette: von der aktiven Sitzung zu den anderen Ansichten desselben Rechners. */
export function jumpCommands(): Command[] {
  const t = active;
  if (!t) return [];
  return (["desktop", "shell", "files"] as Kind[])
    .filter((k) => k !== t.kind)
    .flatMap((k): Command[] => {
      const c = sameHost(t.ctx.conn, k);
      return c ? [{ label: `${KIND_LABEL[k]} dieses Rechners`, hint: c.name, keywords: "gleicher rechner wechseln", run: () => openTab(c, k) }] : [];
    })
    .concat(splitCommands());
}

export function openTab(conn: Connection, kind: Kind, fresh = false, extra?: TabCtx["extra"]) {
  const existing = !fresh && tabs.find((t) => t.ctx.conn.id === conn.id && t.kind === kind && t.state !== "closed");
  if (existing) return activate(existing);

  const id = `tab${++seq}`;
  const pane = Object.assign(document.createElement("div"), { className: `tab-pane tab-${kind}` });
  const toolbar = Object.assign(document.createElement("div"), { className: "tools tab-tools" });
  const status = Object.assign(document.createElement("div"), { className: "status" });
  autoHide(status);
  status.setAttribute("role", "status");
  pane.append(status);
  $("session-panes").append(pane);
  $("session-toolbar").append(toolbar);

  const tabEl = document.createElement("div");
  tabEl.className = "tab";
  tabEl.setAttribute("role", "tab");
  tabEl.tabIndex = 0;
  const label = document.createElement("span");
  label.className = "tab-label";
  const dot = Object.assign(document.createElement("span"), { className: "dot" });
  const x = document.createElement("button");
  x.type = "button";
  x.className = "tab-close";
  x.innerHTML = ICON.close;
  x.title = "Trennen";
  const min = document.createElement("button");
  min.type = "button";
  min.className = "tab-close tab-min";
  min.innerHTML = ICON.minimize;
  min.title = "Minimieren (läuft weiter)";
  tabEl.innerHTML = defaultSvg(conn, kind);
  tabEl.append(dot, label, min, x);

  const tab: Tab = {
    kind,
    tabEl,
    state: "connecting",
    sub: "",
    minimized: false,
    name: "",
    color: "",
    icon: "",
    // kleinste freie Nummer unter den offenen Tabs dieser Verbindung und Art
    slot: (() => {
      const used = new Set(tabs.filter((t) => t.ctx.conn.id === conn.id && t.kind === kind).map((t) => t.slot));
      let n = 0;
      while (used.has(n)) n++;
      return n;
    })(),
    handle: { close() {} },
    ctx: {
      id,
      conn,
      pane,
      toolbar,
      status,
      setSub: (t) => {
        tab.sub = t;
        if (active === tab) $("session-sub").textContent = t;
        tabEl.title = `${conn.name}\n${t}`;
      },
      // Die Bibliothek merkt sich den letzten Tab zum Fortsetzen. Eingaben,
      // Dateiablagen und Zwischenablage gehören nur der sichtbaren Sitzung.
      isActive: () => active === tab && !$("session").hidden && !document.hidden && !document.querySelector("dialog[open]"),
      setState: (s) => {
        if (!tabs.includes(tab)) return;
        const was = tab.state;
        tab.state = s;
        tabEl.dataset.state = s;
        renderActiveBar();
        reconnectBar(tab, was);
      },
      openTab: (k, f) => openTab(conn, k, f),
      slot: () => tab.slot,
      extra,
      closeSelf: () => closeTab(tab),
    },
  };
  tabEl.onclick = () => activate(tab);
  pane.addEventListener("pointerdown", () => active !== tab && !pane.hidden && activate(tab), true);
  tabEl.onkeydown = (e) => {
    if (e.target !== tabEl) return;
    if (e.key === "Enter" || e.key === " ") activate(tab);
    else if (e.key === "F2") (e.preventDefault(), renameTab(tab));
    else if (isMenuKey(e)) {
      e.preventDefault();
      void menu();
    }
  };
  // Klick und gleich danach Ziehen zählt der Browser als Doppelklick: dann nicht umbenennen.
  label.ondblclick = () => !dragging && Date.now() - draggedAt > 500 && void renameTab(tab);
  dragTab(tab);
  min.onclick = (e) => {
    e.stopPropagation();
    minimizeTab(tab);
  };
  x.onclick = (e) => {
    e.stopPropagation();
    closeTab(tab);
  };
  tabEl.oncontextmenu = (e) => {
    e.preventDefault();
    void menu();
  };
  const menu = async () => {
    const v = await openMenu(tabEl, [
      { value: "rename", label: "Umbenennen …", icon: ICON.rename },
      { value: "color", label: "Farbe …", icon: dotSvg(colorCss(tab.color)) },
      { value: "icon", label: "Symbol …", icon: tabSvg(tab) },
      { value: "group", label: "Zu Gruppe hinzufügen …", icon: ICON.plus },
      ...(tab.group ? [{ value: "ungroup", label: "Aus Gruppe entfernen" }] : []),
      { value: "dup", label: `Weitere ${kindName(kind)}-Sitzung`, icon: ICON.plus, disabled: kind === "desktop", separator: true },
      ...(conn.id.startsWith("quick-") ? [{ value: "save", label: "Als Verbindung sichern …", icon: ICON.save }] : []),
      // Geteilte Ansicht: dieser Tab neben dem aktiven (Ausrichtung nach Fensterform), oder die Teilung aufheben.
      ...(inSplit(tab) ? [{ value: "unsplit", label: SPLIT.end, icon: ICON.close, separator: true }]
        : active && active !== tab ? [{ value: "split", label: `Neben «${tabTitle(active)}» zeigen`, icon: autoDir() === "right" ? ICON.splitRight : ICON.splitDown, separator: true }] : []),
      ...(isMobile ? [] : [{ value: "detach", label: detachedWindow ? "Ins Hauptfenster zurück" : "In eigenem Fenster öffnen", icon: ICON.detach, separator: true }]),
      ...(detachedWindow ? [] : [{ value: "workspace", label: "Tabs als Arbeitsbereich sichern …", icon: ICON.save }]),
      { value: "min", label: "Minimieren", icon: ICON.minimize, disabled: detachedWindow },
      ...(tab.handle.reconnect && tab.state === "closed" ? [{ value: "reconnect", label: "Neu verbinden", icon: ICON.refresh, shortcut: keyLabel("Strg+R") }] : []),
      { value: "close", label: "Trennen", icon: ICON.disconnect },
    ]);
    if (v === "reconnect") reconnect(tab);
    if (v === "save") dispatchEvent(new CustomEvent("sesam:save-quick", { detail: conn }));
    if (v === "dup") openTab(conn, kind, true);
    if (v === "detach") detachTab(tab);
    if (v === "min") minimizeTab(tab);
    if (v === "workspace") dispatchEvent(new Event("sesam:save-workspace"));
    if (v === "close") closeTab(tab);
    if (v === "rename") renameTab(tab);
    if (v === "color") pickTabColor(tab);
    if (v === "icon") pickTabIcon(tab);
    if (v === "group") addToGroup(tab);
    if (v === "ungroup") setGroup(tab, undefined);
    if (v === "split" && active) splitWith(active, tab);
    if (v === "unsplit") unsplit();
  };
  // Gespeicherte Angaben dieser Verbindung und Art übernehmen (Werte aus dem localStorage prüfen).
  const s = saved.tabs[slotKey(`${conn.id}|${kind}`, tab.slot)];
  if (s) {
    tab.name = str(s.name);
    tab.color = str(s.color);
    tab.icon = str(s.icon);
    const gn = str(s.group);
    if (gn) {
      const sg = saved.groups[gn];
      tab.group = liveGroups().find((g) => g.name === gn) ?? makeGroup(gn, str(sg?.color), sg?.collapsed === true);
    }
  }
  // Zweiter Tab derselben Verbindung: beide rücken in eine Gruppe mit ihrem Namen (Tab-Leiste bleibt übersichtlich).
  const sib = !tab.group && tabs.find((t) => t.ctx.conn.id === conn.id && !t.minimized);
  if (sib) {
    if (!sib.group) setGroup(sib, liveGroups().find((g) => g.name === conn.name) ?? makeGroup(conn.name, freeColor()));
    tab.group = sib.group;
  }
  const after = tab.group ? lastIndex(tabs, (t) => t.group === tab.group) : -1;
  tabs.splice(after < 0 ? tabs.length : after + 1, 0, tab);
  paintTab(tab);
  tab.ctx.setState("connecting");
  activate(tab);
  tab.handle = factories[kind](tab.ctx);
  // Schnelle Verbindung: sichtbar «In Bibliothek sichern» (vorher nur im Kontextmenü des Tabs versteckt).
  if (conn.id.startsWith("quick-")) {
    const save = toolButton(ICON.save, "In Bibliothek sichern", () => dispatchEvent(new CustomEvent("sesam:save-quick", { detail: conn })), { text: true });
    toolbar.prepend(save);
    addEventListener("sesam:quick-saved", (e) => (e as CustomEvent<string>).detail === conn.id && save.remove());
  }
  // «Abkoppeln» und «Minimieren» vor «Trennen» in jeder Werkzeugleiste (auch für das Menü «Sitzung»).
  // iPad: keine weiteren Fenster, also kein Abkoppeln.
  const extraBtns = isMobile ? [] : [toolButton(ICON.detach, detachedWindow ? "Andocken" : "Abkoppeln", () => detachTab(tab), { shortcut: detachedWindow ? "zurück ins Hauptfenster" : "eigenes Fenster", secondary: true })];
  if (!detachedWindow) extraBtns.push(toolButton(ICON.minimize, "Minimieren", () => minimizeTab(tab), { shortcut: "läuft weiter", secondary: true }));
  const last = toolbar.lastElementChild;
  for (const b of extraBtns) last ? toolbar.insertBefore(b, last) : toolbar.append(b);
  // Vorne: dieselbe Maschine als Desktop, Shell oder Dateien (wie in der Bibliothek).
  const icons: Record<Kind, string> = { desktop: ICON.desktop, shell: ICON.shell, files: ICON.folder };
  const jumps = (["desktop", "shell", "files"] as Kind[]).filter((k) => k !== kind).flatMap((k) => {
    const c = sameHost(conn, k);
    if (c) return [toolButton(icons[k], KIND_LABEL[k], () => openTab(c, k), { shortcut: c === conn ? "dieses Gerät" : c.name, compact: true })];
    // Fehlt der Dienst: anbieten, ihn bei diesem Gerät einzurichten (öffnet «Bearbeiten»).
    if (conn.id.startsWith("local:") || conn.id.startsWith("quick-") || detachedWindow) return [];
    const add = toolButton(icons[k], `${KIND_LABEL[k]} einrichten …`, () => dispatchEvent(new CustomEvent("sesam:edit-connection", { detail: conn.id })), { shortcut: "für dieses Gerät", secondary: true });
    return [add];
  });
  if (jumps.length) toolbar.prepend(...jumps, toolSep());
  overflowMenu(toolbar, last);
}

// ---------- Neu verbinden ----------
// Wie PuTTY: Nach einem Unterbruch bleibt der Tab mit seinem Inhalt stehen, eine Leiste bietet «Neu verbinden» an
// (Enter, Strg+R bzw. ⌘R, Tab-Menü). Shell und VNC versuchen es nach einem Abbruch zuerst selbst (2, 5, 15 s).
const RETRY_MS = [2000, 5000, 15000];
const retries = new WeakMap<Tab, { n: number; timer: number }>();

function reconnect(tab: Tab) {
  if (!tabs.includes(tab) || !tab.handle.reconnect || tab.state !== "closed") return;
  clearTimeout(retries.get(tab)?.timer);
  tab.ctx.extra = undefined; // Übergabe und Startbefehl gelten nur beim ersten Verbinden
  tab.ctx.setState("connecting");
  tab.handle.reconnect();
}

function reconnectBar(tab: Tab, was: Tab["state"]) {
  tab.ctx.pane.querySelector(".reconnect-bar")?.remove();
  const r = retries.get(tab) ?? { n: 0, timer: 0 };
  retries.set(tab, r);
  if (tab.state === "connected") r.n = 0;
  if (tab.state !== "closed" || !tab.handle.reconnect || !tabs.includes(tab)) return;
  const bar = document.createElement("div");
  bar.className = "reconnect-bar";
  bar.setAttribute("role", "alert");
  const text = document.createElement("span");
  const btn = Object.assign(document.createElement("button"), { type: "button", className: "primary", textContent: "Neu verbinden" });
  btn.title = `Neu verbinden (Enter, ${keyLabel("Strg+R")})`;
  btn.onclick = () => reconnect(tab);
  // Nach einem Abbruch einer laufenden Sitzung (nicht nach einem Fehlschlag beim ersten Verbinden) selbst versuchen.
  const auto = tab.handle.autoReconnect && (was === "connected" || (was === "connecting" && r.n > 0)) && r.n < RETRY_MS.length;
  text.textContent = auto ? `Verbindung getrennt · neuer Versuch in ${RETRY_MS[r.n] / 1000} s` : "Verbindung getrennt";
  if (auto) r.timer = window.setTimeout(() => (r.n++, reconnect(tab)), RETRY_MS[r.n]);
  const aid = Object.assign(document.createElement("button"), { type: "button", textContent: "Erste Hilfe …" });
  aid.title = "Schritt für Schritt prüfen, wo die Verbindung hängt";
  aid.onclick = () => dispatchEvent(new CustomEvent("sesam:first-aid", { detail: { id: tab.ctx.conn.id, view: tab.kind } }));
  bar.append(text, ...(tab.ctx.conn.id.startsWith("local:") ? [] : [aid]), btn);
  tab.ctx.pane.append(bar);
}

addEventListener(
  "keydown",
  (e) => {
    const t = active;
    if (!t || t.state !== "closed" || !t.handle.reconnect || !t.ctx.isActive()) return;
    const r = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "r";
    const enter = e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement && !e.target.closest(".xterm"));
    if (!r && !enter) return;
    if (enter && e.target instanceof Element && e.target.closest("button, a, select, [role=tab], [role=button], [contenteditable]")) return;
    e.preventDefault();
    e.stopPropagation();
    reconnect(t);
  },
  true,
);

// ---------- Abkoppeln / Andocken ----------
// Die Verbindung bleibt bestehen: das Backend sendet ab der Übernahme an das neue Fenster.
// Ablauf: Zustand in den localStorage, anderes Fenster übernimmt und meldet `sesam:handoff-done`.
const pending = new Map<string, Tab>();
listen<string>("sesam:handoff-done", (e) => {
  const tab = pending.get(e.payload);
  if (!tab) return;
  pending.delete(e.payload);
  tab.handle.release?.();
  removeTab(tab);
});
// Hauptfenster: Sitzung aus einem abgekoppelten Fenster zurücknehmen.
if (!detachedWindow) listen<string>("sesam:handoff", (e) => takeOver(e.payload));

/** Übergabe aus dem localStorage übernehmen (Hauptfenster: Andocken; neues Fenster: Abkoppeln). */
export function takeOver(token: string) {
  const key = `sesam.handoff.${token}`;
  const raw = localStorage.getItem(key);
  localStorage.removeItem(key);
  if (!raw) return false;
  const h = JSON.parse(raw) as { conn: Connection; kind: Kind; sid: string; state?: unknown; name?: string; color?: string; icon?: string };
  openTab(h.conn, h.kind, true, { attach: { token, sid: h.sid, state: h.state } });
  // Mit `fresh` legt openTab immer einen neuen Tab an; Name, Farbe und Symbol wandern mit, die Gruppe nicht.
  const t = tabs.find((x) => x.ctx.extra?.attach?.token === token);
  if (t) Object.assign(t, { name: str(h.name), color: str(h.color), icon: str(h.icon) }), paintTab(t);
  return true;
}

export async function detachTab(tab: Tab) {
  if (!tabs.includes(tab) || [...pending.values()].includes(tab)) return;
  const why = tab.handle.busy?.();
  if (why) return tell("Gerade nicht möglich", `${why} Bitte warten, bis sie fertig sind.`);
  const info = tab.state === "connected" ? tab.handle.handoff?.() : null;
  if (!info) return tell("Gerade nicht möglich", "Nur verbundene Sitzungen lassen sich in ein anderes Fenster verschieben.");
  const token = crypto.randomUUID();
  try {
    localStorage.setItem(`sesam.handoff.${token}`, JSON.stringify({ conn: tab.ctx.conn, kind: tab.kind, name: tab.name, color: tab.color, icon: tab.icon, ...info }));
  } catch {
    return tell("Gerade nicht möglich", "Der Zustand der Sitzung ist zu gross für die Übergabe.");
  }
  pending.set(token, tab);
  try {
    if (detachedWindow) await emitTo("main", "sesam:handoff", token);
    else await invoke("open_detached", { token, title: tabTitle(tab) });
  } catch (e) {
    pending.delete(token);
    localStorage.removeItem(`sesam.handoff.${token}`);
    return tell("Nicht verschoben", String(e));
  }
  // Kommt keine Bestätigung, bleibt die Sitzung hier.
  setTimeout(() => {
    if (pending.delete(token)) localStorage.removeItem(`sesam.handoff.${token}`);
  }, 20000);
}

/** Tab-Oberfläche entfernen (die Sitzung ist bereits geschlossen oder übergeben). */
function removeTab(tab: Tab) {
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  clearTimeout(retries.get(tab)?.timer);
  retries.delete(tab);
  // Eine späte Bestätigung aus dem zweiten Fenster darf nichts mehr schliessen.
  for (const [token, t] of pending) {
    if (t !== tab) continue;
    pending.delete(token);
    localStorage.removeItem(`sesam.handoff.${token}`);
  }
  tab.ctx.pane.remove();
  tab.ctx.toolbar.remove();
  tab.tabEl.remove();
  tabs.splice(i, 1);
  leavePane(tab);
  renderActiveBar();
}

/** Abgekoppeltes Fenster: Schliessen trennt seine Sitzungen (mit Rückfrage bei laufenden Übertragungen). */
if (detachedWindow) {
  // Schliessen: Standard ist Andocken (Sitzung zurück ins Hauptfenster), sonst Trennen. Das Fenster geht in jedem Fall zu.
  getCurrentWindow().onCloseRequested(async (e) => {
    if (!tabs.length) return;
    e.preventDefault();
    const v = await choose("Fenster schliessen", "Die Sitzung wieder ins Hauptfenster nehmen oder trennen?", "Beim Andocken bleibt die Verbindung bestehen.", "Wieder andocken", "Trennen");
    if (v === null) return;
    for (const t of [...tabs]) {
      if (v === "alt" || t.state !== "connected") await closeTab(t, true);
      else await detachTab(t);
    }
    // Falls ein Andocken nicht bestätigt wird: nach kurzer Zeit trotzdem schliessen (Sitzung bleibt im Hauptfenster nicht erhalten).
    setTimeout(() => {
      for (const t of [...tabs]) closeTab(t, true);
      getCurrentWindow().destroy().catch(() => {});
    }, 8000);
  });
}

/** macOS-Hauptfenster: Schliessen (rot, ⌘W in der Bibliothek) blendet nur das Fenster aus, Sesam bleibt im Dock wie
 *  Terminal; ein Klick aufs Dock-Symbol holt es zurück (lib.rs, Reopen). Offene Sitzungen erst nach Rückfrage trennen. */
if (!detachedWindow && navigator.userAgent.includes("Mac") && getCurrentWindow().label === "main") {
  getCurrentWindow().onCloseRequested(async (e) => {
    e.preventDefault();
    const open = tabs.filter((t) => t.state !== "closed");
    if (open.length && !(await ask("Fenster schliessen?", `${open.length === 1 ? "Die offene Sitzung wird" : `${open.length} offene Sitzungen werden`} getrennt.`, "Schliessen"))) return;
    for (const t of [...tabs]) await closeTab(t, true);
    await getCurrentWindow().hide();
  });
}

/** Für die Tab-Fabriken: nach erfolgreichem Anhängen das abgebende Fenster benachrichtigen. */
export const handoffDone = (token: string) => emit("sesam:handoff-done", token);

/** Sitzung aus der Tab-Leiste nehmen; sie läuft weiter und kommt über «Aktive Sitzungen» zurück. */
export function minimizeTab(tab: Tab) {
  if (!tabs.includes(tab)) return;
  tab.minimized = true;
  leavePane(tab);
  renderActiveBar();
}

// ---------- Geteilte Ansicht ----------
// Zwei Sitzungen in einem Fenster. Sichtbar statt versteckt: Knopf in der Tab-Leiste (an/aus), Kopfzeile je Teil mit
// «Drehen», «Tauschen» und «Nur diesen Teil zeigen», verschiebbarer Trenner, Tab in die Fläche ziehen. Die Teile bleiben
// an ihrem Platz; ein Klick macht einen Teil nur aktiv (Werkzeugleiste, Tastatur). Ein anderer Tab ersetzt den aktiven Teil.
const apple = onApple || isMobile;
/** Bezeichnungen wie im System: macOS/iPadOS «Geteilte Ansicht», Windows/Linux wie Windows Terminal «Bereich teilen». */
export const SPLIT = apple
  ? { name: "Geteilte Ansicht", start: "Geteilte Ansicht", end: "Geteilte Ansicht beenden", beside: "daneben zeigen" }
  : { name: "Bereich teilen", start: "Bereich teilen", end: "Teilung aufheben", beside: "daneben zeigen" };
const RATIO_KEY = "sesam.splitRatio";
let split: { a: Tab; b: Tab; dir: "right" | "down"; ratio: number } | null = null;
const inSplit = (t: Tab) => !!split && (split.a === t || split.b === t);
const clampRatio = (r: number) => Math.min(0.8, Math.max(0.2, Number.isFinite(r) ? r : 0.5));
const savedRatio = () => {
  try {
    return clampRatio(Number(localStorage.getItem(RATIO_KEY) ?? 0.5));
  } catch {
    return 0.5;
  }
};
/** Ausrichtung nach der Form der Fläche: breit = nebeneinander, hoch (iPad hochkant) = untereinander. */
function autoDir(): "right" | "down" {
  const r = $("session-panes").getBoundingClientRect();
  return !r.height || r.width >= r.height * 1.2 ? "right" : "down";
}
/** `b` neben `a` zeigen (a links bzw. oben); `b` wird aktiv. */
function splitWith(a: Tab, b: Tab, dir = autoDir()) {
  if (a === b) return;
  split = { a, b, dir, ratio: savedRatio() };
  a.minimized = b.minimized = false;
  activate(b);
}
function endSplit() {
  split = null;
}

/** Beim Schliessen oder Minimieren bleibt der andere Teil in voller Grösse.
 *  Eine offene Bibliothek oder der Fokus im anderen Teil bleibt erhalten. */
function leavePane(tab: Tab) {
  const other = split?.a === tab ? split.b : split?.b === tab ? split.a : null;
  if (!other && active !== tab) return;
  if (other) endSplit();
  if (active === tab && !tabs.includes(tab)) active = null;
  const next = other ?? [...tabs].reverse().find((t) => !t.minimized);
  if (!next) {
    if (!$("session").hidden) showLibrary();
  } else if (next === active || $("session").hidden) {
    active = next;
    layoutPanes(next);
  } else activate(next);
}

/** Teilung aufheben; `keep` (Standard: der aktive Teil) bleibt sichtbar, der andere läuft als Tab weiter. */
export function unsplit(keep: Tab | null = active) {
  endSplit();
  if (keep) activate(keep);
  else if (active) activate(active);
}
function rotateSplit() {
  if (!split) return;
  split.dir = split.dir === "right" ? "down" : "right";
  activate(active!);
}
function swapSplit() {
  if (!split) return;
  [split.a, split.b] = [split.b, split.a];
  activate(active!);
}

/** Kopfzeile eines Teils: Name und die drei Knöpfe; nur in der geteilten Ansicht sichtbar. Doppelklick: nur diesen Teil. */
const heads = new WeakMap<Tab, { el: HTMLElement; title: HTMLElement; rotate: HTMLButtonElement }>();
function paneHead(t: Tab) {
  let h = heads.get(t);
  if (!h) {
    const el = Object.assign(document.createElement("div"), { className: "pane-head" });
    const title = Object.assign(document.createElement("span"), { className: "pane-title" });
    const rotate = toolButton(ICON.splitDown, "Untereinander", () => rotateSplit());
    const swap = toolButton(ICON.compare, "Seiten tauschen", () => swapSplit());
    const out = toolButton(ICON.fullscreen, "Nur diesen Teil zeigen", () => unsplit(t));
    out.title = "Nur diesen Teil zeigen (der andere läuft als Tab weiter)";
    el.append(title, rotate, swap, out);
    el.addEventListener("dblclick", (e) => !(e.target as HTMLElement).closest("button") && unsplit(t));
    t.ctx.pane.prepend(el);
    h = { el, title, rotate };
    heads.set(t, h);
  }
  return h;
}

/** Trenner zwischen den Teilen: ziehen ändert das Verhältnis (gemerkt), Doppelklick stellt halbe-halbe her. */
function divider() {
  const panes = $("session-panes");
  let d = panes.querySelector<HTMLElement>(":scope > .split-divider");
  if (d) return d;
  d = Object.assign(document.createElement("div"), { className: "split-divider" });
  d.setAttribute("role", "separator");
  d.tabIndex = 0;
  d.title = "Ziehen ändert die Aufteilung, Doppelklick: halbe-halbe";
  const set = (r: number) => {
    if (!split) return;
    split.ratio = clampRatio(r);
    panes.style.setProperty("--split", String(split.ratio));
    d!.setAttribute("aria-valuenow", String(Math.round(split.ratio * 100)));
    try {
      localStorage.setItem(RATIO_KEY, String(split.ratio));
    } catch {}
  };
  d.addEventListener("pointerdown", (e) => {
    if (!split || e.button !== 0) return;
    e.preventDefault();
    d!.setPointerCapture(e.pointerId);
    panes.classList.add("resizing");
    const move = (ev: PointerEvent) => {
      const r = panes.getBoundingClientRect();
      set(split!.dir === "right" ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height);
    };
    const up = () => {
      panes.classList.remove("resizing");
      d!.removeEventListener("pointermove", move);
      d!.removeEventListener("pointerup", up);
      d!.removeEventListener("pointercancel", up);
    };
    d!.addEventListener("pointermove", move);
    d!.addEventListener("pointerup", up);
    d!.addEventListener("pointercancel", up);
  });
  d.addEventListener("dblclick", () => set(0.5));
  d.addEventListener("keydown", (e) => {
    if (!split) return;
    const step = { ArrowLeft: -0.05, ArrowUp: -0.05, ArrowRight: 0.05, ArrowDown: 0.05 }[e.key];
    if (step) (e.preventDefault(), set(split.ratio + step));
  });
  panes.append(d);
  return d;
}

/** Knopf in der Tab-Leiste: ohne Teilung ein Menü «Was daneben?», mit Teilung hebt er sie auf. */
async function splitButtonClick(btn: HTMLElement) {
  if (split) return unsplit();
  const cur = active;
  if (!cur) return;
  const others = tabs.filter((t) => t !== cur && t.state !== "closed");
  const shellHere = cur.kind !== "shell" ? sameHost(cur.ctx.conn, "shell") : null;
  const items = [
    ...others.map((t, i) => ({ value: `tab:${t.ctx.id}`, label: tabTitle(t), icon: tabSvg(t), section: i === 0 ? `Neben «${tabTitle(cur)}» zeigen` : undefined, shortcut: t.minimized ? "minimiert" : undefined })),
    ...(cur.kind === "shell" ? [{ value: "new-shell", label: cur.ctx.conn.id.startsWith("local:") ? "Weiteres Terminal" : `Weitere Shell zu ${cur.ctx.conn.name}`, icon: ICON.plus, section: "Neu daneben öffnen" }] : []),
    ...(shellHere ? [{ value: "host-shell", label: `Shell zu ${cur.ctx.conn.name}`, icon: ICON.shell, section: cur.kind === "shell" ? undefined : "Neu daneben öffnen" }] : []),
    ...(!isMobile && !detachedWindow && !cur.ctx.conn.id.startsWith("local:") ? [{ value: "terminal", label: "Lokales Terminal", icon: ICON.shell, section: cur.kind === "shell" || shellHere ? undefined : "Neu daneben öffnen" }] : []),
  ];
  if (!items.length) return tell(SPLIT.name, "Öffne eine zweite Sitzung, um sie neben dieser zu zeigen.");
  const v = await openMenu(btn, items);
  if (!v || active !== cur) return;
  if (v.startsWith("tab:")) {
    const t = tabs.find((x) => x.ctx.id === v.slice(4));
    if (t) splitWith(cur, t);
    return;
  }
  // Neu öffnen: der neue Tab kommt daneben (rechts bzw. unten) und bekommt die Tastatur.
  if (v === "new-shell") openTab(cur.ctx.conn, "shell", true);
  else if (v === "host-shell" && shellHere) openTab(shellHere, "shell", true);
  else if (v === "terminal") await (await import("./terminal")).openTerminal();
  if (active && active !== cur) splitWith(cur, active);
}

/** Tab aus der Leiste in die Sitzungsfläche ziehen: rechte bzw. untere Hälfte zeigt ihn daneben. */
function splitDropZone(x: number, y: number): "right" | "down" | null {
  const r = $("session-panes").getBoundingClientRect();
  if ($("session").hidden || x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
  // Näher am rechten Rand: nebeneinander, näher am unteren: untereinander.
  return (r.right - x) / r.width <= (r.bottom - y) / r.height ? "right" : "down";
}
function markDropZone(dir: "right" | "down" | null) {
  const panes = $("session-panes");
  let z = panes.querySelector<HTMLElement>(":scope > .split-drop");
  if (!dir) return z?.remove();
  if (!z) {
    z = Object.assign(document.createElement("div"), { className: "split-drop" });
    z.textContent = SPLIT.beside[0].toUpperCase() + SPLIT.beside.slice(1);
    panes.append(z);
  }
  z.dataset.dir = dir;
}

function activate(tab: Tab) {
  if (!tabs.includes(tab)) return;
  // Ein Tab ausserhalb der Teilung ersetzt den aktiven Teil (wie Split Screen in Edge); ein Teil der Teilung wird nur aktiv.
  if (split && !inSplit(tab) && active && inSplit(active)) {
    if (split.a === active) split.a = tab;
    else split.b = tab;
  } else if (split && !inSplit(tab)) split = null;
  if (split && (!tabs.includes(split.a) || !tabs.includes(split.b) || split.a === split.b)) split = null;
  if (active && active !== tab) {
    active.tabEl.setAttribute("aria-selected", "false");
    active.handle.onHide?.();
  }
  active = tab;
  tab.minimized = false;
  if (tab.group?.collapsed) (tab.group.collapsed = false), remember();
  layoutTabs();
  layoutPanes(tab);
  $("library").hidden = true;
  $("session").hidden = false;
  // Bei vielen Tabs den aktiven sichtbar halten, auch wenn die Werkzeugleiste danach breiter wird.
  requestAnimationFrame(() => tab.tabEl.scrollIntoView({ block: "nearest", inline: "nearest" }));
  tab.handle.onShow?.();
}

function layoutPanes(tab: Tab) {
  const panes = $("session-panes");
  panes.classList.toggle("split-right", split?.dir === "right");
  panes.classList.toggle("split-down", split?.dir === "down");
  if (split) {
    panes.style.setProperty("--split", String(split.ratio));
    divider().setAttribute("aria-orientation", split.dir === "right" ? "vertical" : "horizontal");
  }
  for (const t of tabs) {
    const part = split ? (t === split.a ? "a" : t === split.b ? "b" : "") : "";
    t.ctx.pane.classList.toggle("split-a", part === "a");
    t.ctx.pane.classList.toggle("split-b", part === "b");
    t.ctx.pane.classList.toggle("split-active", !!part && t === tab);
    t.ctx.pane.hidden = t !== tab && !part;
    t.ctx.toolbar.hidden = t !== tab;
    t.tabEl.setAttribute("aria-selected", String(t === tab));
    t.tabEl.classList.toggle("split-partner", !!part && t !== tab);
    if (part) {
      const h = paneHead(t);
      h.title.textContent = tabTitle(t);
      h.el.classList.toggle("active", t === tab);
      const next = split!.dir === "right" ? "Untereinander" : "Nebeneinander";
      h.rotate.innerHTML = split!.dir === "right" ? ICON.splitDown : ICON.splitRight;
      h.rotate.title = next;
      h.rotate.setAttribute("aria-label", next);
    }
    heads.get(t)?.el.toggleAttribute("hidden", !part);
  }
  const btn = document.getElementById("split-btn");
  if (btn) {
    btn.classList.toggle("on", !!split);
    btn.setAttribute("aria-pressed", String(!!split));
    btn.title = split ? `${SPLIT.end} (beide laufen als Tabs weiter)` : `${SPLIT.start}: zweite Sitzung daneben zeigen`;
    btn.setAttribute("aria-label", split ? SPLIT.end : SPLIT.start);
    // Mit Teilung steht der Weg zurück als Text am Knopf.
    btn.classList.toggle("with-text", !!split);
    btn.innerHTML = split ? `${ICON.splitRight}<span>${SPLIT.end}</span>` : ICON.splitRight;
  }
  $("session-title").textContent = tab.name || tab.ctx.conn.name;
  $("session-sub").textContent = tab.sub;
}

/** Befehlspalette: Teilung ein, aus, drehen. */
function splitCommands(): Command[] {
  const cur = active;
  if (!cur) return [];
  if (split) return [
    { label: SPLIT.end, keywords: "split teilen geteilt nebeneinander untereinander", run: () => unsplit() },
    { label: split.dir === "right" ? "Geteilte Ansicht: untereinander" : "Geteilte Ansicht: nebeneinander", keywords: "split drehen ausrichtung", run: rotateSplit },
    { label: "Geteilte Ansicht: Seiten tauschen", keywords: "split tauschen", run: swapSplit },
  ];
  return tabs.filter((t) => t !== cur && t.state !== "closed").map((t) => ({ label: `${tabTitle(t)} ${SPLIT.beside}`, hint: SPLIT.name, keywords: "split teilen geteilt nebeneinander", run: () => splitWith(cur, t) }));
}

export function showLibrary() {
  // Abgekoppeltes Fenster ohne Sitzungen: schliessen.
  if (detachedWindow) return void (tabs.length ? activate(tabs[tabs.length - 1]!) : getCurrentWindow().destroy());
  active?.handle.onHide?.();
  $("session").hidden = true;
  $("library").hidden = false;
  renderActiveBar();
  onLibrary();
}

export async function closeTab(tab: Tab, force = false) {
  const why = tab.handle.busy?.();
  if (why && !force && !(await ask("Sitzung trennen?", why, "Trennen"))) return;
  if (!tabs.includes(tab)) return;
  tab.handle.close();
  removeTab(tab);
}

// ---------- Name, Farbe, Symbol, Gruppen ----------

/** Beschriftung, Symbol und Titel eines Tabs nach einer Änderung neu setzen. */
function paintTab(t: Tab) {
  const [min, x] = t.tabEl.querySelectorAll(".tab-close");
  t.tabEl.firstElementChild!.outerHTML = tabSvg(t);
  t.tabEl.querySelector(".tab-label")!.textContent = tabTitle(t);
  min?.setAttribute("aria-label", `${tabTitle(t)} minimieren`);
  x?.setAttribute("aria-label", `${tabTitle(t)} trennen`);
  if (active === t) $("session-title").textContent = t.name || t.ctx.conn.name;
  const h = heads.get(t);
  if (h) h.title.textContent = tabTitle(t);
  renderActiveBar();
}

/** Tab-Leiste in der Reihenfolge von `tabs` aufbauen, vor jeder Gruppe ihr Chip. Nur bei Änderung umhängen (Fokus bleibt). */
function layoutTabs() {
  const want: HTMLElement[] = [];
  let prev: TabGroup | undefined;
  for (const t of tabs) {
    if (t.group && t.group !== prev) want.push(groupChip(t.group));
    prev = t.group;
    t.tabEl.hidden = t.minimized || !!t.group?.collapsed;
    t.tabEl.style.setProperty("--tab-color", colorCss(t.color) || colorCss(t.group?.color) || "transparent");
    want.push(t.tabEl);
  }
  const box = $("tabs");
  const all = $("tabs-all");
  all.hidden = tabs.length < 4;
  if (!all.innerHTML) (all.innerHTML = ICON.search), (all.onclick = () => dispatchEvent(new Event("sesam:all-tabs")));
  // Mausrad scrollt die Tab-Leiste waagrecht (wie in Edge und Windows Terminal).
  box.onwheel ??= (e: WheelEvent) => {
    if (!e.deltaY || box.scrollWidth <= box.clientWidth) return;
    e.preventDefault();
    box.scrollLeft += e.deltaY;
  };
  if (want.length !== box.children.length || want.some((el, i) => box.children[i] !== el)) box.replaceChildren(...want);
}

function groupChip(g: TabGroup) {
  const n = tabs.filter((t) => t.group === g).length;
  g.el.style.setProperty("--tab-color", colorCss(g.color) || "var(--chrome-muted)");
  g.el.setAttribute("aria-expanded", String(!g.collapsed));
  g.el.setAttribute("aria-label", `Gruppe ${g.name}, ${n} Tab(s)`);
  g.el.title = g.collapsed ? "Gruppe aufklappen" : "Gruppe zuklappen (Sitzungen laufen weiter)";
  g.el.replaceChildren(Object.assign(document.createElement("span"), { className: "tab-label", textContent: g.name }));
  if (g.collapsed) g.el.append(Object.assign(document.createElement("span"), { className: "tab-group-count", textContent: String(n) }));
  return g.el;
}

function makeGroup(name: string, color: string, collapsed = false): TabGroup {
  const g: TabGroup = { name, color, collapsed, el: document.createElement("button") };
  g.el.type = "button";
  g.el.className = "tab-group";
  g.el.onclick = () => toggleGroup(g);
  g.el.oncontextmenu = (e) => {
    e.preventDefault();
    void groupMenu(g);
  };
  g.el.onkeydown = (e) => {
    if (!isMenuKey(e)) return;
    e.preventDefault();
    void groupMenu(g);
  };
  dropTarget(g.el, () => ({ before: tabs.find((t) => t.group === g) ?? null, group: g }));
  return g;
}

function toggleGroup(g: TabGroup) {
  g.collapsed = !g.collapsed;
  // Zuklappen mit aktivem Tab darin: zu einem sichtbaren Tab wechseln (falls es einen gibt).
  if (g.collapsed && active?.group === g) {
    const next = tabs.find((t) => !t.minimized && !t.group?.collapsed);
    if (next) activate(next);
  }
  layoutTabs();
  remember();
}

async function groupMenu(g: TabGroup) {
  const members = () => tabs.filter((t) => t.group === g);
  const v = await openMenu(g.el, [
    { value: "rename", label: "Umbenennen …", icon: ICON.rename },
    { value: "color", label: "Farbe …", icon: dotSvg(colorCss(g.color)) },
    { value: "ungroup", label: "Gruppe auflösen", separator: true },
    { value: "close", label: "Alle Tabs der Gruppe trennen …", icon: ICON.disconnect },
  ]);
  if (v === "rename") {
    const to = await askText("Gruppe umbenennen", "Neuer Name der Tab-Gruppe.", "Umbenennen", g.name);
    if (to && to !== g.name) {
      for (const e of Object.values(saved.tabs)) if (e.group === g.name) e.group = to;
      delete saved.groups[g.name];
      g.name = to;
    }
  }
  if (v === "color") {
    const c = await colorMenu(g.el, g.color);
    if (c !== null) g.color = c;
  }
  if (v === "ungroup") {
    for (const e of Object.values(saved.tabs)) if (e.group === g.name) delete e.group;
    for (const t of members()) t.group = undefined;
  }
  if (v === "close") {
    const m = members();
    if (!(await ask(`Gruppe «${g.name}» trennen?`, `${m.length} Sitzung(en) werden getrennt.`, "Trennen"))) return;
    for (const t of m) await closeTab(t);
  }
  renderActiveBar();
  remember(...members());
}

/** Direkt im Tab umbenennen: Enter oder Wegklicken übernimmt, Esc bricht ab, leer = automatischer Name. */
function renameTab(tab: Tab) {
  const label = tab.tabEl.querySelector<HTMLElement>(".tab-label")!;
  if (label.querySelector("input")) return;
  const before = tabTitle(tab);
  const input = Object.assign(document.createElement("input"), { className: "tab-rename", value: before, placeholder: tab.ctx.conn.name, spellcheck: false });
  input.setAttribute("aria-label", "Tab umbenennen");
  label.replaceChildren(input);
  input.select();
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (save && v !== before) {
      tab.name = v;
      remember(tab);
    }
    paintTab(tab);
    if (document.activeElement === input || document.activeElement === document.body) tab.tabEl.focus();
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  };
  input.onblur = () => finish(true);
  // Klicks und Ziehen im Feld gehören dem Text, nicht dem Tab.
  for (const ev of ["pointerdown", "click", "dblclick"] as const) input.addEventListener(ev, (e) => e.stopPropagation());
}

async function pickTabColor(tab: Tab) {
  const c = await colorMenu(tab.tabEl, tab.color);
  if (c === null) return;
  tab.color = c;
  paintTab(tab);
  remember(tab);
}

async function pickTabIcon(tab: Tab) {
  const v = await openMenu(
    tab.tabEl,
    Object.entries(TAB_ICONS).map(([value, i]) => ({ value, label: i.label, icon: i.svg || kindSvg(tab.kind) })),
    { checked: tab.icon, listbox: true },
  );
  if (v === null) return;
  tab.icon = v;
  paintTab(tab);
  remember(tab);
}

/** Nächste noch freie Gruppenfarbe (wie Edge): sonst sieht man nicht, welche Tabs dazugehören. */
function freeColor() {
  const used = new Set(liveGroups().map((x) => x.color));
  return Object.keys(GROUP_COLORS).find((k) => k && !used.has(k)) ?? Object.keys(GROUP_COLORS).find(Boolean) ?? "";
}

async function addToGroup(tab: Tab) {
  const gs = liveGroups().filter((g) => g !== tab.group);
  const v = await openMenu(tab.tabEl, [
    ...gs.map((g, i) => ({ value: String(i), label: g.name, icon: dotSvg(colorCss(g.color)) })),
    { value: "new", label: "Neue Gruppe …", icon: ICON.plus, separator: gs.length > 0 },
  ]);
  if (v === null) return;
  let g = gs[Number(v)];
  if (v === "new") {
    const name = await askText("Neue Gruppe", "Name der Tab-Gruppe. Danach wählst du die Farbe.", "Weiter");
    if (!name) return;
    const auto = freeColor();
    g = liveGroups().find((x) => x.name === name) ?? makeGroup(name, (await colorMenu(tab.tabEl, auto)) ?? auto); // «Keine» bleibt möglich
  }
  if (g) setGroup(tab, g);
}

/** Tab in eine Gruppe (ans Ende) oder aus ihr heraus (direkt hinter die Gruppe) setzen. */
function setGroup(tab: Tab, g: TabGroup | undefined) {
  const anchor = g ?? tab.group;
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  const last = lastIndex(tabs, (t) => t.group === anchor);
  tabs.splice(last < 0 ? i : last + 1, 0, tab);
  tab.group = g;
  if (g) g.collapsed = false;
  renderActiveBar();
  remember(tab);
}

/** Tab vor `before` (null = ans Ende) und in `group` setzen. */
function moveTab(tab: Tab, before: Tab | null, group: TabGroup | undefined) {
  if (before === tab) return;
  tabs.splice(tabs.indexOf(tab), 1);
  tabs.splice(before ? tabs.indexOf(before) : tabs.length, 0, tab);
  tab.group = group;
  if (group) group.collapsed = false;
  renderActiveBar();
  remember(tab);
}

// ---------- Ziehen (Zeiger); Tastatur-Alternative ist das Kontextmenü ----------
let draggedAt = 0; // Ende des letzten Ziehens (Doppelklick danach ist kein Umbenennen)
let dragging: Tab | null = null;
const dropTargets = new WeakMap<HTMLElement, (x: number) => { before: Tab | null; group: TabGroup | undefined }>();

function dropTarget(el: HTMLElement, at: (x: number) => { before: Tab | null; group: TabGroup | undefined }) {
  dropTargets.set(el, at);
}

function dragTab(tab: Tab) {
  // Linke Hälfte: davor, rechte Hälfte: dahinter; die Gruppe des Ziel-Tabs wird übernommen (Gruppen bleiben zusammenhängend).
  dropTarget(tab.tabEl, (x) => {
    const r = tab.tabEl.getBoundingClientRect();
    const rest = tabs.filter((t) => t !== dragging);
    return { before: x < r.left + r.width / 2 ? tab : (rest[rest.indexOf(tab) + 1] ?? null), group: tab.group };
  });
  let start: { x: number; y: number; id: number } | null = null;
  let over: HTMLElement | null = null;
  const mark = (el: HTMLElement | null) => {
    over?.classList.remove("drop-target");
    over = el;
    el?.classList.add("drop-target");
  };
  tab.tabEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    tab.tabEl.setPointerCapture(e.pointerId); // auch schnelles Ziehen nach unten in die Fläche erkennen
  });
  tab.tabEl.addEventListener("pointermove", (e) => {
    if (!start || e.pointerId !== start.id) return;
    if (!dragging) {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6) return;
      dragging = tab;
      draggedAt = Date.now();
      tab.tabEl.setPointerCapture(e.pointerId);
      tab.tabEl.classList.add("dragging");
    }
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>(".tab, .tab-group") ?? null;
    mark(el && el !== tab.tabEl && dropTargets.has(el) ? el : null);
    markDropZone(active && active !== tab && !el ? splitDropZone(e.clientX, e.clientY) : null);
  });
  const end = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    start = null;
    if (dragging !== tab) return;
    const target = over;
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const zone = active && active !== tab && !target ? splitDropZone(e.clientX, e.clientY) : null;
    mark(null);
    markDropZone(null);
    tab.tabEl.classList.remove("dragging");
    const d = target ? dropTargets.get(target)!(e.clientX) : null;
    dragging = null;
    draggedAt = Date.now();
    if (zone && active) splitWith(split && inSplit(tab) ? (split.a === tab ? split.b : split.a) : active, tab, zone);
    else if (d) moveTab(tab, d.before, d.group);
    // Freie Fläche der Leiste: ans Ende, ohne Gruppe.
    else if (under?.closest("#tabs") && !under.closest(".tab, .tab-group")) moveTab(tab, null, undefined);
  };
  tab.tabEl.addEventListener("pointerup", end);
  tab.tabEl.addEventListener("pointercancel", (e) => {
    mark(null);
    markDropZone(null);
    tab.tabEl.classList.remove("dragging");
    if (start?.id === e.pointerId) start = null;
    dragging = null;
  });
}

/** Leiste «Aktive Sitzungen» in der Bibliothek. */
function renderActiveBar() {
  layoutTabs();
  const bar = $("active-sessions");
  bar.hidden = tabs.length === 0;
  bar.replaceChildren(
    Object.assign(document.createElement("span"), { className: "active-title", textContent: "Aktive Sitzungen" }),
    ...tabs.map((t) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.dataset.state = t.state;
      b.innerHTML = tabSvg(t);
      b.title = t.minimized ? "Minimiert – klicken zum Fortsetzen" : "Zur Sitzung wechseln";
      b.append(Object.assign(document.createElement("span"), { className: "dot" }), groupDot(t.color || t.group?.color || ""),document.createTextNode(`${tabTitle(t)}${t.group ? ` (${t.group.name})` : ""}${t.minimized ? " (minimiert)" : ""}`));
      b.onclick = () => activate(t);
      return b;
    }),
  );
  dispatchEvent(new CustomEvent("sesam:tabs", { detail: tabs.length })); // iPhone: Zahl im Tab «Sitzungen»
}

/** iPhone, Tab «Sitzungen»: zur zuletzt gezeigten Sitzung, sonst zur jüngsten. */
export function showSession() {
  const t = active && tabs.includes(active) ? active : tabs[tabs.length - 1];
  if (t) activate(t);
}

/** Menübefehl «Sitzung»: Werkzeugknopf des aktiven Tabs über seine Beschriftung auslösen. */
export function runTool(label: string) {
  if (label === "Bibliothek") return showLibrary();
  if (label === "Nächster Tab" || label === "Vorheriger Tab") {
    if (!tabs.length) return;
    const open = tabs.filter((t) => (!t.minimized && !t.group?.collapsed) || t === active);
    if (!open.length) return;
    const j = active ? open.indexOf(active) : -1;
    return activate(open[(j + (label === "Nächster Tab" ? 1 : open.length - 1) + open.length) % open.length]!);
  }
  if (!active || $("session").hidden) return false;
  const b = active.ctx.toolbar.querySelector<HTMLButtonElement>(`button[data-tool="${CSS.escape(label)}"]:not(:disabled)`);
  b?.click();
  return !!b;
}

/** Werkzeugknopf mit Icon; Tooltip mit Tastenkürzel. */
/** Sekundäre Aktionen (Klasse `secondary`) wandern in ein Überlauf-Menü «…» vor `before`: ruhigere Werkzeugleiste. */
function overflowMenu(toolbar: HTMLElement, before: Element | null) {
  const items = [...toolbar.querySelectorAll<HTMLButtonElement>("button.tool.secondary")].filter((b) => !b.hidden);
  const compactable = () => [...toolbar.querySelectorAll<HTMLButtonElement>("button.compact-only"), ...toolbar.querySelectorAll<HTMLButtonElement>("button.compactable")].filter((b) => !b.hidden);
  if (!items.length && !compactable().length) return;
  for (const b of items) b.hidden = true;
  // Trennstriche ohne sichtbare Knöpfe dazwischen ausblenden
  let prevSep: HTMLElement | null = null;
  let seen = false;
  for (const el of [...toolbar.children] as HTMLElement[]) {
    if (el.classList.contains("tool-sep")) {
      if (!seen) el.hidden = true;
      prevSep = el;
      seen = false;
    } else if (!el.hidden) seen = true;
  }
  if (prevSep && !seen) prevSep.hidden = true;
  const more = toolButton(ICON.more, "Weitere Aktionen", async () => {
    const compact = document.body.classList.contains("compact") ? compactable() : [];
    const shown = [...compact, ...items].filter((b) => !b.disabled && b.dataset.na !== "1");
    const v = await openMenu(
      more,
      shown.map((b, i) => ({
        value: String(i),
        label: b.getAttribute("aria-label") ?? "",
        icon: b.querySelector("svg")?.outerHTML,
        checked: b.classList.contains("on"),
        section: b.dataset.section,
        // Trennlinie nach der Ansicht (compact-only) und vor dem Seltenen (secondary)
        separator: i > 0 && (i === compact.length || (b.classList.contains("compactable") && shown[i - 1].classList.contains("compact-only"))),
      })),
    );
    if (v === null) return;
    setFallbackAnchor(more);
    shown[Number(v)]?.click();
    setFallbackAnchor(null);
  });
  if (!items.length) more.classList.add("compact-more");
  before ? toolbar.insertBefore(more, before) : toolbar.append(more);
}

/** `compact`: in der kompakten Leiste nur im Menü «…»; `compactOnly`: nur dort (z. B. Ersatz für eine Segmentauswahl). */
export function toolButton(icon: string, label: string, onClick: () => void, opts: { shortcut?: string; text?: boolean; danger?: boolean; secondary?: boolean; compact?: boolean; compactOnly?: boolean; section?: string } = {}) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `tool${opts.text ? " with-text" : ""}${opts.danger ? " danger" : ""}${opts.secondary ? " secondary" : ""}${opts.compact ? " compactable" : ""}${opts.compactOnly ? " compact-only" : ""}`;
  if (opts.section) b.dataset.section = opts.section;
  b.innerHTML = icon;
  if (opts.text) b.append(Object.assign(document.createElement("span"), { textContent: label }));
  b.title = opts.shortcut ? `${label} (${keyLabel(opts.shortcut)})` : label;
  b.setAttribute("aria-label", label);
  b.dataset.tool = label; // fester deutscher Schlüssel für runTool (aria-label kann übersetzt sein)
  b.onclick = onClick;
  return b;
}

export const toolSep = () => Object.assign(document.createElement("span"), { className: "tool-sep" });

/** Selbstprüfung: derselbe Rechner über die eigene Verbindung oder einen Bibliothekseintrag mit gleicher Adresse. */
if (import.meta.env?.DEV) {
  const c = (id: string, address: string, p: Partial<Connection>) => ({ id, address, ...p }) as Connection;
  const ssh = c("a", "Pi.local", { sshPort: 22 });
  const rdp = c("b", "pi.local ", { rdpPort: 3389 });
  console.assert(sameHost(ssh, "shell", [rdp]) === ssh && sameHost(ssh, "desktop", [ssh, rdp]) === rdp, "sameHost");
  console.assert(sameHost(ssh, "desktop", [c("x", "anderer", { vncPort: 5900 })]) === null && sameHost(c("local:1", "", {}), "shell") === null, "sameHost leer");
}
