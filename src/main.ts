import "./i18n"; // zuerst: übersetzt alles, was danach ins DOM kommt
import { deText, locale, tr } from "./i18n";
import { api, CERT_CHANGED, CERT_UNKNOWN, desktopProtocol, filesProtocol, ftpLabel, type Connection, type Group, type Workspace } from "./api";
import { ICON } from "./icons";
import { groupDot, groupMenu, initGroups, moveGroupBefore } from "./groups";
import { shellTab } from "./shell";
import { desktopTab } from "./desktop";
import { filesTab } from "./files";
import { detachedWindow, detachToken, initTabs, jumpCommands, openTab, openWorkspace, snapshotTabs, tabCommands, runTool, setLibrary, showLibrary, showSession, takeOver } from "./tabs";
import { ask, askPassword, askText, choose, tell } from "./ui";
import { openImport } from "./importer";
import { openHelp, topicFor, topics } from "./help";
import { connectionCommands, initPalette } from "./palette";
import { clipHistory, initClipHistory } from "./cliphistory";
import { initTitlebar, isMac, isMobile, isPhone, keyLabel } from "./titlebar";
import { explainRdpError, fetchPorts } from "./ubuntu";
import { initTerminal, openTerminal } from "./terminal";
import { appSettings, applyAppearance, LINKS, openLink, openSettings, openWebsite, settingsWindow, updateNotice } from "./settings";
import { openFirstAid, serviceOf, type Service } from "./firstaid";
import { unlockDesktop } from "./unlock";
import { openPermissions } from "./permissions";
import { isTouch } from "./osk";
import { initQuick } from "./quick";
import { runOnTarget } from "./setup";
import { initFieldHelp } from "./fieldhelp";
import { openRecall } from "./recall";
import { checkHealth, healthFacts, healthOf, needsAttention, openMulti } from "./fleet";
import { forgetThumb, osIcon, renderThumb } from "./thumbs";
import { adoptFromConnection, initCreds, openCred, pickKeyFile } from "./creds";
import { invoke } from "@tauri-apps/api/core";
import { getCurrent as deepLinkCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { ICON_CHEVRON, openMenu } from "./menu";
import { emitTo, listen } from "@tauri-apps/api/event";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import { enhanceSelect } from "./menu";

// Native Auswahllisten durch eigene Menüs ersetzen (einmal beim Start).
function thumbEl(c: Connection, kind: string) {
  const t = el("div", { class: "thumb" }, el("span", { class: "badge" }, kind));
  renderThumb(t, c);
  return t;
}
const credSelect = (document.getElementById("editor-form") as HTMLFormElement).elements.namedItem("credentialId") as HTMLSelectElement;
const credMenu = enhanceSelect(credSelect);
/** Auswahl «Zugangsdaten» füllen; bei gespeicherten Daten eigene Felder ausblenden. */
async function fillCreds(selectedId: string | null) {
  const list = await api.credsList().catch(() => []);
  credSelect.replaceChildren(
    new Option("Eigene für diese Verbindung", ""),
    ...list.map(([c]) => new Option(`${c.name}${c.user ? ` (${c.user})` : ""}`, c.id)),
  );
  credSelect.value = selectedId ?? "";
  credMenu.sync();
  syncCredFields();
}
function syncCredFields() {
  document.getElementById("editor-form")!.classList.toggle("uses-cred", credSelect.value !== "");
  document.getElementById("cred-adopt")!.hidden = credSelect.value !== "" || !editing || !(editing.hasPassword || editing.hasKey) || !items.some((x) => x.id === editing!.id);
}
credSelect.addEventListener("change", syncCredFields);
initCreds();
addEventListener("sesam:creds-changed", () => editing && fillCreds(credSelect.value || null));
addEventListener("sesam:creds-changed", () => editing && svcPickers.forEach((p) => void p.fill(p.value())));
document.getElementById("cred-adopt")!.onclick = async () => {
  if (!editing) return;
  const c = await adoptFromConnection(editing.id, editing.user ? `${editing.user} (${editing.name})` : editing.name);
  if (c) {
    editing.credentialId = c.id;
    await fillCreds(c.id);
    reload();
  }
};
const formEls = (document.getElementById("editor-form") as HTMLFormElement).elements;

const fld = (n: string) => formEls.namedItem(n) as HTMLInputElement;
/** Kurzer Hinweis unter «Anmelden mit», je nach Servertyp (Art des Zugangs bzw. Betriebssystem). */
function syncRdpNote() {
  const target = (formEls.namedItem("rdpTarget") as HTMLSelectElement | null)?.value ?? "";
  const os = (formEls.namedItem("os") as HTMLSelectElement | null)?.value ?? "";
  const gnome = target !== "" || os === "ubuntu";
  $("rdp-login-note").textContent =
    target === "login" ? "Die Zugangsdaten der Systemfreigabe (Sesam-Setup-Script oder «sudo grdctl --system»); danach meldest du dich mit dem Ubuntu-Konto an."
    : gnome ? "Die Zugangsdaten aus Einstellungen › System › Remote-Desktop des Ubuntu-PCs."
    : os === "windows" ? "Meist das Windows-Konto, bei einem Microsoft-Konto die E-Mail-Adresse."
    : os === "linux" || os === "raspberry" ? "Bei xrdp das Linux-Konto."
    : "";
}

/** Gespeicherte Zugangsdaten auch pro Dienst (RDP, VNC, Gateway): Liste, «Eigene …» mit Feldern, «Neue speichern …». */
const NEW_CRED = "__new";
/** Nur RDP: «Wie unter Anmeldung» (keine eigenen Zugangsdaten). */
const SAME_CRED = "__same";
const svcPickers = (["rdpCredentialId", "vncCredentialId", "gatewayCredentialId"] as const).map((name) => {
  const sel = formEls.namedItem(name) as HTMLSelectElement;
  const fields = sel.closest(".own-svc, .adv-fields")!.querySelector<HTMLElement>(".own-fields")!;
  const menu = enhanceSelect(sel);
  let last = "";
  const isRdp = name === "rdpCredentialId";
  const sync = () => {
    fields.hidden = sel.value !== "";
    // RDP: eine Auswahl statt Schalter + Auswahl; der versteckte Schalter steuert weiter das Speichern.
    if (isRdp) (fld("rdpOwn").checked = sel.value !== SAME_CRED), syncRdpNote();
  };
  const fill = async (selected: string | null) => {
    const list = await api.credsList().catch(() => []);
    sel.replaceChildren(
      ...(isRdp ? [new Option("Wie unter «Anmeldung»", SAME_CRED)] : []),
      new Option(sel.dataset.own!, ""),
      ...list.map(([c]) => new Option(`${c.name}${c.user ? ` (${c.user})` : ""}`, c.id)),
      new Option("Neue Zugangsdaten speichern …", NEW_CRED),
    );
    sel.value = last = selected && list.some(([c]) => c.id === selected) ? selected : isRdp && !fld("rdpOwn").checked ? SAME_CRED : "";
    menu.sync();
    sync();
  };
  sel.addEventListener("change", async () => {
    if (sel.value !== NEW_CRED) return ((last = sel.value), sync());
    const c = await openCred(null);
    await fill(c ? c.id : last);
  });
  return { name, sel, fill, value: () => (sel.value === SAME_CRED ? null : sel.value || null) };
});
const keyModeMenu = enhanceSelect(formEls.namedItem("keyMode") as HTMLSelectElement);
const fileTransferMenu = enhanceSelect(formEls.namedItem("fileTransfer") as HTMLSelectElement);
const ftpSecurity = formEls.namedItem("ftpSecurity") as HTMLSelectElement;
const ftpSecurityMenu = enhanceSelect(ftpSecurity);
const vncQualityMenu = enhanceSelect(formEls.namedItem("vncQuality") as HTMLSelectElement);
const jumpHost = formEls.namedItem("jumpHost") as HTMLSelectElement;
const jumpHostMenu = enhanceSelect(jumpHost);
const osMenu = enhanceSelect(formEls.namedItem("os") as HTMLSelectElement);
(formEls.namedItem("os") as HTMLSelectElement).addEventListener("change", syncRdpNote);

// ---------- RDP zu Ubuntu: «Was möchtest du öffnen?» mit genau einem Zugangsdaten-Block ----------
const rdpTargetSel = formEls.namedItem("rdpTarget") as HTMLSelectElement;
const rdpTargetMenu = enhanceSelect(rdpTargetSel);
let rdpPorts: [string, number][] = [];
function syncRdpTarget() {
  const v = rdpTargetSel.value;
  document.getElementById("rdp-session-row")!.hidden = v !== "session";
  if (v) (document.querySelector<HTMLDetailsElement>(".rdp-adv")!.open = true); // bewusst gewählt: sichtbar lassen
  if (v === "login" && !fld("rdpPort").value) fld("rdpPort").value = "3389";
  syncRdpNote();
}
rdpTargetSel.addEventListener("change", () => {
  if (rdpTargetSel.value === "login") fld("rdpPort").value = "3389";
  syncRdpTarget();
});
fld("rdpSessionUser").addEventListener("input", () => {
  const hit = rdpPorts.find(([u]) => u === fld("rdpSessionUser").value.trim());
  if (hit) fld("rdpPort").value = String(hit[1]);
  syncRdpTarget();
});
document.getElementById("rdp-ports-fetch")!.onclick = async () => {
  const note = document.getElementById("rdp-ports-note")!;
  const host = fld("address").value.trim();
  if (!host) return void (note.textContent = "Zuerst Hostname oder IP-Adresse eintragen.");
  note.textContent = "Lese …";
  try {
    rdpPorts = await fetchPorts(host, Number(fld("sshPort").value) || 22, fld("user").value.trim(), fld("password").value || undefined, editing && items.some((x) => x.id === editing!.id) ? editing.id : undefined);
    document.getElementById("rdp-users")!.replaceChildren(...rdpPorts.map(([u, p]) => new Option(`Port ${p}`, u)));
    note.textContent = rdpPorts.length ? `Gefunden: ${rdpPorts.map(([u, p]) => `${u} (${p})`).join(", ")}` : "Keine festen Ports eingerichtet.";
  } catch (e) {
    note.textContent = String(e);
  }
};
document.getElementById("rdp-check")!.onclick = async () => {
  const out = document.getElementById("rdp-check-result")!;
  if (!editing || !items.some((x) => x.id === editing!.id)) return void (out.textContent = "Bitte zuerst sichern, dann prüfen.");
  out.textContent = "Prüfe (gespeicherter Stand) …";
  const c = editing;
  let trust: string | undefined;
  let remember = true;
  for (;;) {
    try {
      await api.rdpCheck(c.id, trust, remember);
      out.textContent = "Stimmt: die Zugangsdaten wurden angenommen.";
    } catch (e) {
      const msg = String(e);
      const changed = msg.startsWith(CERT_CHANGED);
      if (trust === undefined && (changed || msg.startsWith(CERT_UNKNOWN))) {
        const fp = msg.slice((changed ? CERT_CHANGED : CERT_UNKNOWN).length);
        const choice = await choose(
          changed ? "Zertifikat hat sich geändert" : "Unbekanntes Zertifikat",
          changed
            ? `Das Zertifikat von ${c.address}:${c.rdpPort} ist nicht mehr dasselbe wie beim letzten Mal. Das kann ein Angriff sein. Nur fortfahren, wenn das Zertifikat auf dem Server erneuert wurde.`
            : `${c.address}:${c.rdpPort} nutzt ein eigenes Zertifikat. Vergleiche den Fingerabdruck mit dem Server, bevor du ihm vertraust.`,
          `SHA-256
${fp.replace(/^SHA256:/, "").toLowerCase()}`,
          changed ? "Neuem Zertifikat vertrauen" : "Vertrauen und prüfen",
          "Nur dieses Mal prüfen",
        );
        if (choice) {
          trust = fp;
          remember = choice === "ok";
          continue;
        }
        out.textContent = "Nicht geprüft: Zertifikat nicht bestätigt.";
      } else out.textContent = explainRdpError(msg, c);
    }
    break;
  }
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let items: Connection[] = [];
/** Gruppen in der Reihenfolge der Seitenleiste (auch leere). */
let groups: Group[] = [];
let workspaces: Workspace[] = [];
type Smart = "fav" | "recent" | "online" | "attention";
let filter: { kind: "all" } | { kind: "group"; name: string } | { kind: Smart } = { kind: "all" };
const SMART: Record<Smart, string> = { fav: "Favoriten", recent: "Zuletzt verwendet", online: "Erreichbar", attention: "Braucht Aufmerksamkeit" };
const filterTitle = () => (filter.kind === "all" ? "Alle Verbindungen" : filter.kind === "group" ? filter.name : SMART[filter.kind]);
// Favoriten je Gerät (lokal gemerkt). shortcut: nicht in der Bibliothek gespeichert, kommt mit dem Bibliotheks-Abgleich dorthin.
const FAV_KEY = "sesam.favorites";
let favs = new Set<string>();
try {
  favs = new Set(JSON.parse(localStorage.getItem(FAV_KEY) ?? "[]"));
} catch {}
function toggleFav(id: string) {
  if (!favs.delete(id)) favs.add(id);
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify([...favs]));
  } catch {}
  render();
}
const RECENT_DAYS = 30;
const recentlyUsed = (c: Connection) => Date.now() - (Date.parse(c.lastUsed ?? "") || 0) < RECENT_DAYS * 864e5;
const inFilter = (c: Connection) =>
  filter.kind === "all" ? true
  : filter.kind === "group" ? c.group === filter.name
  : filter.kind === "fav" ? favs.has(c.id)
  : filter.kind === "recent" ? recentlyUsed(c)
  : filter.kind === "attention" ? needsAttention(c.id)
  : !!reachOf.get(c.id);
// iPhone: Gruppen als Filter-Chips unter der Suche (phoneGroups)
const phoneGroupBar = Object.assign(document.createElement("div"), { className: "phone-groups", ariaLabel: "Gruppen" });
phoneGroupBar.setAttribute("role", "toolbar");
let selected: string | null = null;
/** Gerade angezeigte Verbindungen (für die Pfeiltasten in der Liste). */
let shown: Connection[] = [];

// Darstellung «Kacheln / Liste» und Sortierung der Liste, lokal gemerkt.
type SortKey = "name" | "address" | "services" | "group" | "lastUsed";
const VIEW_KEY = "sesam.library";
let prefs: { view: "grid" | "list"; sort: SortKey; desc: boolean; sidebar?: boolean; sidebarPortrait?: boolean; details?: boolean; collapsed?: string[]; listDefault?: boolean } = { view: "list", sort: "name", desc: false };
try {
  prefs = { ...prefs, ...JSON.parse(localStorage.getItem(VIEW_KEY) ?? "{}") };
} catch {
  /* Standard */
}
// Runde 17: Liste mit «Zuletzt verwendet» ist neu der Standard; einmal umstellen, danach gilt die eigene Wahl.
if (!prefs.listDefault) (prefs.view = "list"), (prefs.listDefault = true), queueMicrotask(() => savePrefs());
const savePrefs = () => {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(prefs));
  } catch {
    /* nicht gemerkt */
  }
};
const services = (c: Connection) => [c.rdpPort && "RDP", c.vncPort && "VNC", c.sshPort && "SSH", c.ftpPort && "FTP"].filter(Boolean) as string[];
const byName = (a: Connection, b: Connection) => a.name.localeCompare(b.name, locale, { numeric: true });
const SORT: Record<SortKey, (a: Connection, b: Connection) => number> = {
  name: byName,
  address: (a, b) => a.address.localeCompare(b.address, locale, { numeric: true }),
  services: (a, b) => services(a).join(" ").localeCompare(services(b).join(" ")),
  // Ohne Gruppe zuletzt (aufsteigend)
  group: (a, b) => (a.group || "￿").localeCompare(b.group || "￿", locale),
  lastUsed: (a, b) => (Date.parse(a.lastUsed ?? "") || 0) - (Date.parse(b.lastUsed ?? "") || 0),
};

/** «vor 3 Tagen», «gestern», «Nie». */
function ago(iso: string | null) {
  const t = Date.parse(iso ?? "");
  if (!t) return "Nie";
  const s = (t - Date.now()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const units = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]] as const;
  for (const [u, n] of units) if (Math.abs(s) >= n) return rtf.format(Math.round(s / n), u);
  return "gerade eben";
}

const el = (tag: string, props: Record<string, string> = {}, ...kids: (Node | string)[]) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
};

let startLinkDone = false;
// ---------- Online-Status und Wake-on-LAN ----------
/** Latenz je Verbindung (ms), null = nicht erreichbar, fehlt = noch nicht geprüft. */
const reachOf = new Map<string, number | null>();
function onlineDot(c: Connection) {
  const ms = reachOf.get(c.id);
  if (ms === undefined) return el("span", { class: "online-dot unknown", "aria-hidden": "true" });
  const label = ms === null ? "Nicht erreichbar" : `Erreichbar · ${ms} ms`;
  return el("span", { class: `online-dot ${ms === null ? "off" : "on"}`, title: label, role: "img", "aria-label": label });
}
let probing = false;
/** Alle Verbindungen prüfen (höchstens 4 gleichzeitig), danach neu zeichnen. Alle 30 s, solange die Bibliothek sichtbar ist. */
async function probeAll() {
  if (probing || document.hidden || $("library").hidden || !appSettings().onlineProbe) return;
  probing = true;
  const queue = items.filter((c) => c.address);
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) reachOf.set(c.id, await api.connReach(c.id).catch(() => null));
  }));
  probing = false;
  render();
}
setInterval(() => void probeAll(), 30000);
async function wakeAndOpen(c: Connection) {
  try {
    await api.connWake(c.id);
  } catch (e) {
    return tell("Aufwecken nicht möglich", String(e));
  }
  const notice = new AbortController();
  void ask("Aufwecken …", `Sesam hat ${c.name} ein Wake-on-LAN-Signal geschickt und verbindet, sobald der Rechner antwortet (höchstens 2 Minuten).`, "OK", null, notice.signal);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const ms = await api.connReach(c.id).catch(() => null);
    if (ms !== null) {
      reachOf.set(c.id, ms);
      notice.abort();
      render();
      return open(c, mainView(c));
    }
  }
  notice.abort();
  tell("Keine Antwort", `${c.name} hat nach 2 Minuten nicht geantwortet. Ist Wake-on-LAN im BIOS/UEFI und in der Netzwerkkarte eingeschaltet, und ist der Rechner im selben Netz?`);
}

async function reload() {
  try {
    [items, groups, workspaces] = await Promise.all([api.list(), api.groupsList(), api.workspacesList().catch(() => [])]);
  } catch (e) {
    tell("Bibliothek nicht lesbar", String(e));
  }
  const f = filter;
  if (f.kind === "group" && !groups.some((g) => g.name === f.name)) filter = { kind: "all" };
  render();
  void probeAll();
  if (!startLinkDone && !detachedWindow) {
    startLinkDone = true;
    deepLinkCurrent().then((urls) => urls?.forEach(handleLink)).catch(() => {});
  }
}

// Doppelklick: Der erste Klick wählt aus, dabei erscheinen die Details rechts und die Karten rücken. Der zweite Klick
// landet dann oft auf einer anderen Karte; er zählt noch zum ersten, geöffnet wird die zuerst angeklickte Verbindung.
const DOUBLE_MS = 450;
let lastPick = { id: "", t: 0 };
// iPhone: Navigationsstapel Gruppen › Verbindungen › Details; Tippen öffnet die Details als eigene Seite. Nicht gemerkt.
const phone = { side: false, details: false };
function pick(c: Connection) {
  if (isPhone) return void ((selected = c.id), (phone.details = true), panels(), render());
  const now = performance.now();
  if (now - lastPick.t < DOUBLE_MS && lastPick.id !== c.id) return;
  lastPick = { id: c.id, t: now };
  selected = c.id;
  render();
}
function openPicked(c: Connection) {
  if (isPhone) return;
  const first = performance.now() - lastPick.t < DOUBLE_MS * 2 ? items.find((x) => x.id === lastPick.id) : undefined;
  const target = first ?? c;
  open(target, mainView(target));
}

function render() {
  phoneGroups();
  const navItem = (label: string, count: number, on: boolean, click: () => void, group?: string, color = "") => {
    const a = el("button", { type: "button", class: "nav-item", "aria-current": on ? "page" : "false" }, el("span", {}, groupDot(color), label), el("span", { class: "count" }, String(count)));
    a.onclick = () => (isPhone && ((phone.side = false), panels()), click());
    if (group !== undefined) a.dataset.group = group;
    return a;
  };
  const all = navItem("Alle", items.length, filter.kind === "all", () => ((filter = { kind: "all" }), render()), "");
  // Intelligente Ordner: nur zeigen, wenn sie etwas enthalten (Erreichbar nur mit eingeschalteter Prüfung).
  const smart = (Object.keys(SMART) as Smart[])
    .map((k) => [k, items.filter((c) => (k === "fav" ? favs.has(c.id) : k === "recent" ? recentlyUsed(c) : k === "attention" ? needsAttention(c.id) : !!reachOf.get(c.id))).length] as const)
    .filter(([k, n]) => n > 0 || filter.kind === k)
    .map(([k, n]) => {
      const a = navItem(SMART[k], n, filter.kind === k, () => ((filter = { kind: k }), render()));
      a.classList.add(`smart-${k}`);
      return a;
    });
  all.oncontextmenu = (e) => (e.preventDefault(), groupAction(all, null));
  const header = el("div", { class: "nav-header" }, "Gruppen");
  header.oncontextmenu = (e) => (e.preventDefault(), groupAction(all, null));
  // Arbeitsbereiche: ein Klick öffnet die gesicherte Anordnung von Tabs.
  const wsItems = workspaces.map((w) => {
    const a = el("button", { type: "button", class: "nav-item nav-ws", title: `${w.tabs.length} Tabs öffnen · Rechtsklick: bearbeiten` }, el("span", {}, w.name), el("span", { class: "count" }, String(w.tabs.length)));
    a.firstElementChild!.insertAdjacentHTML("afterbegin", ICON.splitRight);
    a.onclick = () => (isPhone && ((phone.side = false), panels()), void runWorkspace(w));
    a.oncontextmenu = (e) => (e.preventDefault(), void workspaceMenu(a, w));
    return a;
  });
  $("nav").replaceChildren(
    all,
    ...smart,
    ...(wsItems.length ? [el("div", { class: "nav-header" }, "Arbeitsbereiche"), ...wsItems] : []),
    ...(groups.length ? [header] : []),
    ...groups.map((g) => {
      const a = navItem(g.name, items.filter((c) => c.group === g.name).length, filter.kind === "group" && filter.name === g.name, () => ((filter = { kind: "group", name: g.name }), render()), g.name, g.color);
      a.title = "Rechtsklick: Gruppe bearbeiten · Ziehen: Reihenfolge ändern";
      a.onpointerdown = (e) => dragGroup(e, a, g.name);
      a.oncontextmenu = (e) => (e.preventDefault(), groupAction(a, g));
      return a;
    }),
  );
  $("groups").replaceChildren(...groups.map((g) => el("option", { value: g.name })));
  $("title").textContent = filterTitle();

  const q = ($<HTMLInputElement>("search").value || "").toLowerCase();
  const dir = prefs.desc ? -1 : 1;
  const visible = items
    .filter(inFilter)
    .filter((c) => !q || `${c.name} ${c.address} ${c.group}`.toLowerCase().includes(q))
    .sort(filter.kind === "recent" ? (a, b) => -SORT.lastUsed(a, b) : prefs.view === "list" ? (a, b) => SORT[prefs.sort](a, b) * dir || byName(a, b) : byName);
  shown = visible;
  // Fokus nach dem Neuzeichnen auf der Auswahl halten (Pfeiltasten, Klick).
  const refocus = $("grid").contains(document.activeElement) || $("conn-rows").contains(document.activeElement);
  const list = prefs.view === "list" && !isPhone; // iPhone: immer Zeilen (Karten als Liste, phone.css)
  for (const r of document.querySelectorAll<HTMLInputElement>("[name=libView]")) r.checked = r.value === prefs.view;
  $("grid").hidden = list;
  $("no-match").hidden = list || !items.length || visible.length > 0;
  $("conn-table").hidden = !list || !items.length;
  if (list) shown = renderTable(visible);
  else $("conn-rows").replaceChildren();
  renderRecent(list && filter.kind === "all" && !q && items.length > 6);

  $("grid").replaceChildren(
    ...(list ? [] : visible).map((c) => {
      const proto = desktopProtocol(c);
      const kind = proto ? proto.toUpperCase() : c.sshPort ? "Shell" : c.ftpPort ? "FTP" : "–";
      const card = el(
        "button",
        { type: "button", class: "card", "aria-pressed": String(c.id === selected) },
        thumbEl(c, kind),
        el("div", { class: "card-name" }, c.name),
        el("div", { class: "card-sub" }, onlineDot(c), c.user ? `${c.user}@${c.address}` : c.address),
      );
      card.onclick = () => pick(c);
      card.onpointerdown = (e) => dragCard(e, card, c);
      card.ondblclick = () => openPicked(c);
      card.oncontextmenu = (e) => (e.preventDefault(), cardMenu(card, c));
      // Ein Gerät, drei Türen: Desktop, Shell, Dateien als eigene Knöpfe; der Standarddienst ist hervorgehoben.
      const doors = doorButtons(c);
      return el("div", { class: "card-wrap" }, card, el("div", { class: "doors" }, ...doors));
    }),
  );
  $("empty").hidden = items.length > 0;
  // Leer: nur ein Hauptknopf (im Leerzustand), nicht derselbe zweimal.
  $("new").hidden = items.length === 0;
  if (refocus) $(list ? "conn-rows" : "grid").querySelector<HTMLElement>(list ? "tr[tabindex='0']" : ".card[aria-pressed=true]")?.focus();
  renderDetails();
}

async function runWorkspace(w: Workspace) {
  const missing = await openWorkspace(w, (id) => items.find((c) => c.id === id));
  if (missing.length) tell("Arbeitsbereich unvollständig", `${missing.length} Verbindung(en) aus «${w.name}» gibt es nicht mehr in der Bibliothek. Rechtsklick auf den Arbeitsbereich › «Mit offenen Tabs ersetzen» sichert den aktuellen Stand.`);
}
async function storeWorkspaces(list: Workspace[]) {
  try {
    await api.workspacesSave(list);
    workspaces = list;
    dispatchEvent(new Event("sesam:library-changed"));
    render();
  } catch (e) {
    tell("Arbeitsbereich nicht gesichert", String(e));
  }
}
/** Offene Tabs unter einem Namen sichern (gleicher Name = ersetzen). */
async function saveWorkspace(replace?: Workspace) {
  const name = replace?.name ?? (await askText("Arbeitsbereich sichern", "Sesam merkt sich die offenen Tabs, ihre Reihenfolge und die geteilte Ansicht. Ein Klick in der Seitenleiste öffnet sie später wieder. Name:", "Sichern"))?.trim();
  if (!name) return;
  const ws = snapshotTabs(name);
  if (!ws) return tell("Keine Tabs offen", "Öffne zuerst die Verbindungen, die zum Arbeitsbereich gehören sollen.");
  const i = workspaces.findIndex((w) => w.name === name);
  if (i >= 0 && !replace && !(await ask("Arbeitsbereich ersetzen?", `«${name}» gibt es schon. Mit den offenen Tabs ersetzen?`, "Ersetzen", "Abbrechen"))) return;
  await storeWorkspaces(i >= 0 ? workspaces.map((w, j) => (j === i ? ws : w)) : [...workspaces, ws]);
}
async function workspaceMenu(anchor: HTMLElement, w: Workspace) {
  const v = await openMenu(anchor, [
    { value: "open", label: "Öffnen", icon: ICON.splitRight },
    { value: "replace", label: "Mit offenen Tabs ersetzen", icon: ICON.save, disabled: !snapshotTabs(w.name) },
    { value: "rename", label: "Umbenennen …", icon: ICON.rename, separator: true },
    { value: "link", label: "Link kopieren (für Kurzbefehle)", icon: ICON.link },
    { value: "delete", label: "Löschen …", icon: ICON.trash, separator: true },
  ]);
  if (v === "link") void api.clipWrite(`sesam://workspace?name=${encodeURIComponent(w.name)}`);
  if (v === "open") void runWorkspace(w);
  if (v === "replace") void saveWorkspace(w);
  if (v === "rename") {
    const name = (await askText("Arbeitsbereich umbenennen", "Neuer Name:", "Umbenennen", w.name))?.trim();
    if (name && name !== w.name) void storeWorkspaces(workspaces.map((x) => (x === w ? { ...w, name } : x)));
  }
  if (v === "delete" && (await ask("Arbeitsbereich löschen?", `«${w.name}» wird entfernt. Verbindungen und offene Tabs bleiben.`, "Löschen", "Abbrechen"))) void storeWorkspaces(workspaces.filter((x) => x !== w));
}
addEventListener("sesam:save-workspace", () => void saveWorkspace());

/** Hinweis neben dem Namen, wenn die letzte Zustandsprüfung etwas gefunden hat. */
function attnBadge(c: Connection) {
  const a = healthOf(c.id)?.h?.attention ?? [];
  if (!a.length) return [];
  return [el("span", { class: "attn", role: "img", "aria-label": a.map(tr).join(" · "), title: a.map(tr).join(" · ") }, String(a.length))];
}
let healthBusy = false;
async function fleetHealth(list: Connection[]) {
  if (healthBusy) return;
  healthBusy = true;
  try {
    await checkHealth(list, render);
  } finally {
    healthBusy = false;
  }
  if (list.length > 1 && list.some((c) => needsAttention(c.id))) ((filter = { kind: "attention" }), render());
}
/** Verbindungen einer Gruppe (null = alle) mit SSH. */
const sshIn = (group: string | null) => items.filter((c) => c.sshPort && (group === null || c.group === group));
addEventListener("sesam:fleet", (e) => {
  const d = (e as CustomEvent<{ action: "health" | "run"; group: string | null }>).detail;
  const list = sshIn(d.group);
  if (d.action === "health") void fleetHealth(list);
  else openMulti(list, d.group ? `Befehl auf «${d.group}»` : "Befehl auf allen Servern");
});

/** Türen einer Verbindung (Desktop, Shell, Dateien), der Standarddienst hervorgehoben; in Karten und Listenzeilen. */
function doorButtons(c: Connection) {
  return (
    [
      ["desktop", ICON.desktop, "Desktop", !!desktopProtocol(c)],
      ["shell", ICON.shell, "Shell", !!c.sshPort],
      ["files", ICON.folder, "Dateien", !!filesProtocol(c)],
    ] as const
  )
    .filter(([, , , on]) => on)
    .map(([view, icon, label]) => {
      const b = el("button", { type: "button", class: `door door-${view}${view === mainView(c) ? " default" : ""}`, title: `${label} öffnen${view === mainView(c) ? ` (${isMobile ? "Doppeltippen" : "Doppelklick"})` : ""}`, "aria-label": `${label} von ${c.name} öffnen` });
      b.innerHTML = icon;
      b.onclick = (e) => (e.stopPropagation(), open(c, view));
      b.ondblclick = (e) => e.stopPropagation();
      return b;
    });
}
function favButton(c: Connection) {
  const on = favs.has(c.id);
  const b = el("button", { type: "button", class: `door fav${on ? " on" : ""}`, "aria-pressed": String(on), title: on ? "Aus den Favoriten entfernen" : "Zu den Favoriten", "aria-label": `${c.name}: Favorit` });
  b.innerHTML = ICON.star;
  b.onclick = (e) => (e.stopPropagation(), toggleFav(c.id));
  b.ondblclick = (e) => e.stopPropagation();
  return b;
}

/** «Zuletzt verwendet»: die vier zuletzt geöffneten Verbindungen mit Vorschaubild über der Liste (nur «Alle», ohne Suche). */
function renderRecent(on: boolean) {
  const recent = on ? items.filter((c) => c.lastUsed).sort((a, b) => -SORT.lastUsed(a, b)).slice(0, 4) : [];
  const box = $("recent");
  box.hidden = recent.length < 2;
  box.replaceChildren(
    ...(box.hidden ? [] : [el("h2", { class: "lib-recent-title" }, "Zuletzt verwendet")]),
    ...(box.hidden ? [] : recent).map((c) => {
      const proto = desktopProtocol(c);
      const b = el("button", { type: "button", class: "lib-recent-card", "aria-pressed": String(c.id === selected), title: `${c.name} · ${ago(c.lastUsed)}` }, thumbEl(c, ""), el("span", { class: "lib-recent-text" }, el("span", { class: "lib-recent-name" }, onlineDot(c), c.name), el("span", { class: "lib-recent-sub" }, `${proto ? proto.toUpperCase() : c.sshPort ? "Shell" : "FTP"} · ${ago(c.lastUsed)}`)));
      b.onclick = () => pick(c);
      b.ondblclick = () => openPicked(c);
      b.oncontextmenu = (e) => (e.preventDefault(), cardMenu(b, c));
      return b;
    }),
  );
}

/** Listenansicht: eine Zeile je Verbindung, unter «Alle» nach Gruppen gegliedert (einklappbar); nur die ausgewählte
 *  (sonst die erste) Zeile ist per Tab erreichbar. Gibt die Verbindungen in angezeigter Reihenfolge zurück. */
function renderTable(visible: Connection[]): Connection[] {
  for (const th of document.querySelectorAll<HTMLElement>("#conn-table th[data-key]"))
    th.setAttribute("aria-sort", th.dataset.key === prefs.sort ? (prefs.desc ? "descending" : "ascending") : "none");
  const svcIcon: Record<string, string> = { RDP: ICON.desktop, VNC: ICON.screencast, SSH: ICON.shell, FTP: ICON.globe };
  const port: Record<string, (c: Connection) => number | null> = { RDP: (c) => c.rdpPort, VNC: (c) => c.vncPort, SSH: (c) => c.sshPort, FTP: (c) => c.ftpPort };
  // Gruppiert nur bei «Alle», Sortierung nach Name, mit Gruppen; sonst eine flache Liste.
  const grouped = filter.kind === "all" && prefs.sort === "name" && groups.length > 0 && !($<HTMLInputElement>("search").value || "").trim();
  $("conn-table").classList.toggle("grouped", grouped);
  const collapsed = new Set(prefs.collapsed ?? []);
  const sections: [string | null, Connection[]][] = grouped
    ? [...groups.map((g) => [g.name, visible.filter((c) => c.group === g.name)] as [string, Connection[]]), ["", visible.filter((c) => !c.group || !groups.some((g) => g.name === c.group))] as [string, Connection[]]].filter(([, l]) => l.length)
    : [[null, visible]];
  const order = sections.flatMap(([g, l]) => (g !== null && collapsed.has(g) ? [] : l));
  const tabId = order.some((c) => c.id === selected) ? selected : order[0]?.id;
  const row = (c: Connection) => {
    const svc = el("td", { class: "svc-col" });
    for (const s of services(c)) {
      const i = el("span", { class: "svc-icon", role: "img", "aria-label": s, title: `${s} · Port ${port[s](c)}` });
      i.innerHTML = svcIcon[s];
      svc.append(i);
    }
    const grp = el("td", {}, ...(c.group ? [groupDot(groups.find((g) => g.name === c.group)?.color ?? ""), c.group] : ["–"]));
    const date = el("td", { class: "date-col" }, ago(c.lastUsed));
    if (c.lastUsed) date.title = new Date(c.lastUsed).toLocaleString(locale);
    const os = el("span", { class: "row-os", "aria-hidden": "true" });
    os.innerHTML = osIcon(c.os) || ICON.desktop;
    const name = el("td", { class: "name" }, os, onlineDot(c), el("span", { class: "row-name" }, c.name), ...attnBadge(c));
    const act = el("td", { class: "act-col" }, el("span", { class: "row-doors" }, ...doorButtons(c), favButton(c)));
    if (favs.has(c.id)) act.classList.add("is-fav");
    const tr = el("tr", { "aria-selected": String(c.id === selected), "data-id": c.id }, name, el("td", { class: "mono" }, c.address), svc, grp, date, act);
    tr.tabIndex = c.id === tabId ? 0 : -1;
    tr.onclick = () => pick(c);
    tr.onpointerdown = (e) => dragCard(e, tr, c);
    tr.ondblclick = () => openPicked(c);
    tr.oncontextmenu = (e) => (e.preventDefault(), cardMenu(tr, c));
    return tr;
  };
  const head = (g: string, n: number) => {
    const shut = collapsed.has(g);
    const b = el("button", { type: "button", class: "grp-toggle", "aria-expanded": String(!shut) }, groupDot(groups.find((x) => x.name === g)?.color ?? ""), g || "Ohne Gruppe", el("span", { class: "count" }, String(n)));
    b.insertAdjacentHTML("afterbegin", ICON_CHEVRON);
    b.onclick = () => {
      if (!collapsed.delete(g)) collapsed.add(g);
      prefs.collapsed = [...collapsed];
      savePrefs();
      render();
    };
    return el("tr", { class: "grp-row" }, el("th", { colspan: "6", scope: "rowgroup" }, b));
  };
  $("conn-rows").replaceChildren(
    ...sections.flatMap(([g, l]) => (g === null ? l.map(row) : [head(g, l.length), ...(collapsed.has(g) ? [] : l.map(row))])),
    ...(visible.length ? [] : [el("tr", {}, el("td", { class: "empty", colspan: "6" }, "Keine Verbindungen gefunden."))]),
  );
  return order;
}

// Liste: Spaltenköpfe sortieren (Knopf: Enter/Leertaste), Pfeiltasten wählen, Enter verbindet.
for (const th of document.querySelectorAll<HTMLElement>("#conn-table th[data-key]")) {
  th.querySelector("button")!.onclick = () => {
    const k = th.dataset.key as SortKey;
    prefs.desc = prefs.sort === k ? !prefs.desc : k === "lastUsed"; // Neueste zuerst
    prefs.sort = k;
    savePrefs();
    render();
  };
}
$("conn-rows").onkeydown = (e) => {
  const rows = [...$<HTMLTableSectionElement>("conn-rows").rows].filter((r) => r.dataset.id);
  const i = rows.indexOf(document.activeElement as HTMLTableRowElement);
  const c = shown[i];
  if (i < 0 || !c) return;
  const j = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: shown.length - 1, PageDown: i + 10, PageUp: i - 10 }[e.key];
  if (j !== undefined) selected = shown[Math.max(0, Math.min(shown.length - 1, j))].id;
  else if (e.key === "Enter") open(c, mainView(c));
  else if (e.key === " ") selected = c.id;
  else return;
  e.preventDefault();
  render();
};
for (const r of document.querySelectorAll<HTMLInputElement>("[name=libView]")) r.onchange = () => ((prefs.view = r.value as typeof prefs.view), savePrefs(), render());
for (const s of document.querySelectorAll<HTMLElement>(".view-switch .seg-icon, .sidebar-settings .seg-icon")) s.innerHTML = ICON[s.dataset.icon as keyof typeof ICON];

// Seitenleiste und Details ein- und ausblenden (wie die Split View von iPadOS), gemerkt. iPad: Details anfangs aus
// und als Blatt über den Karten, Seitenleiste im Hochformat anfangs aus (eigene Einstellung je Ausrichtung).
const portrait = matchMedia("(orientation: portrait)");
const sideKey = () => (isMobile && portrait.matches ? "sidebarPortrait" : "sidebar");
function panels() {
  const side = isPhone ? phone.side : (prefs[sideKey()] ?? !(isMobile && portrait.matches));
  const det = isPhone ? phone.details : (prefs.details ?? !isMobile);
  document.body.classList.toggle("no-sidebar", !side);
  document.body.classList.toggle("no-details", !det);
  $("toggle-sidebar").setAttribute("aria-pressed", String(side));
  $("toggle-details").setAttribute("aria-pressed", String(det));
}
$("toggle-details").innerHTML = ICON.info;
$("toggle-sidebar").onclick = () => (isPhone ? (phone.side = true) : ((prefs[sideKey()] = document.body.classList.contains("no-sidebar")), savePrefs()), panels());
const setDetails = (on: boolean) => (isPhone ? (phone.details = on) : ((prefs.details = on), savePrefs()), panels());
// iPhone: Suche unter dem grossen Titel (wie iOS), «Neue Verbindung» als Symbol in der Leiste, Titel über den Gruppen.
// Umkehrbar, weil das iPhone Duo beim Aufklappen zur iPad-Oberfläche wechselt (titlebar.ts, «sesam:phone»).
const search = document.querySelector<HTMLElement>(".search")!;
const searchHome = { parent: search.parentElement!, next: search.nextSibling };
const wide = { newHtml: $("new").innerHTML, newLabel: $("new").getAttribute("aria-label"), backHtml: $("session-back").innerHTML, backLabel: $("session-back").getAttribute("aria-label") };
const attr = (id: string, name: string, v: string | null) => (v === null ? $(id).removeAttribute(name) : $(id).setAttribute(name, v));
function phoneChrome() {
  if (isPhone) {
    $("title").closest(".list-head")!.after(search);
    search.after(phoneGroupBar);
  } else {
    searchHome.parent.insertBefore(search, searchHome.next);
    phoneGroupBar.remove();
  }
  $("toggle-sidebar").innerHTML = isPhone ? `${ICON.navBack}<span>Gruppen</span>` : ICON.sidebar;
  $("new").innerHTML = isPhone ? ICON.plus : wide.newHtml;
  attr("new", "aria-label", isPhone ? "Neue Verbindung" : wide.newLabel);
  $("session-back").innerHTML = isPhone ? `${ICON.navBack}<span>Bibliothek</span>` : wide.backHtml;
  attr("session-back", "aria-label", isPhone ? "Bibliothek" : wide.backLabel);
  if (isMobile) $("open-on-label").textContent = isPhone ? "Standardansicht" : "Bei Doppeltippen öffnen";
}
phoneChrome();

// iPhone: Tab-Leiste unten (Verbindungen, Sitzungen, Einstellungen) wie in iOS-Apps; Gruppen als Filter über der Liste.
const phoneTabs = $("phone-tabs");
for (const i of phoneTabs.querySelectorAll<HTMLElement>(".seg-icon")) i.innerHTML = ICON[i.dataset.icon as keyof typeof ICON];
const tabBtn = (t: string) => phoneTabs.querySelector<HTMLButtonElement>(`[data-tab=${t}]`)!;
const markTab = () => {
  const settingsOpen = ($("settings") as HTMLDialogElement).open;
  const cur = settingsOpen ? "settings" : $("session").hidden ? "library" : "session";
  // Einstellungen sind ein modales Blatt (alles andere ist dann träge): die Leiste solange ins Blatt hängen.
  const home = $("settings") as HTMLDialogElement;
  if (settingsOpen && isPhone) home.append(phoneTabs);
  else if (phoneTabs.parentElement === home) $("session").before(phoneTabs);
  for (const b of phoneTabs.querySelectorAll("button")) b.setAttribute("aria-current", b.dataset.tab === cur ? "page" : "false");
};
const closeSettings = () => ($("settings") as HTMLDialogElement).open && ($("settings") as HTMLDialogElement).close();
tabBtn("library").onclick = () => (closeSettings(), showLibrary());
tabBtn("session").onclick = () => (closeSettings(), showSession());
tabBtn("settings").onclick = () => void openSettings();
addEventListener("sesam:tabs", (e) => {
  const n = (e as CustomEvent<number>).detail;
  tabBtn("session").disabled = n === 0;
  const count = tabBtn("session").querySelector<HTMLElement>(".phone-tab-count")!;
  count.hidden = n === 0;
  count.textContent = String(n);
  markTab();
});
new MutationObserver(markTab).observe($("session"), { attributes: true, attributeFilter: ["hidden"] });
new MutationObserver(markTab).observe($("settings"), { attributes: true, attributeFilter: ["open"] });
function phoneGroups() {
  phoneGroupBar.hidden = !groups.length;
  const chip = (label: string, on: boolean, f: typeof filter, color = "", g: Group | null = null) => {
    const b = el("button", { type: "button", class: "chip", "aria-pressed": String(on) }, groupDot(color), label);
    b.onclick = () => ((filter = f), render());
    b.oncontextmenu = (e) => (e.preventDefault(), groupAction(b, g));
    return b;
  };
  phoneGroupBar.replaceChildren(
    chip("Alle", filter.kind === "all", { kind: "all" }),
    ...groups.map((g) => chip(g.name, filter.kind === "group" && filter.name === g.name, { kind: "group", name: g.name }, g.color, g)),
  );
}
addEventListener("sesam:phone", () => {
  // Zugeklappt: wieder bei der Liste der gewählten Gruppe beginnen; offene Sitzungen, Blätter und Auswahl bleiben.
  phone.side = false;
  phone.details = false;
  phoneChrome();
  markTab();
  panels();
  render();
});
$("toggle-details").onclick = () => setDetails(document.body.classList.contains("no-details"));
portrait.addEventListener("change", panels);
panels();

/** Kontextmenü der Seitenleiste (Gruppe oder «Neue Gruppe»). */
async function groupAction(anchor: HTMLElement, g: Group | null) {
  const count = g ? items.filter((c) => c.group === g.name).length : 0;
  const r = await groupMenu(anchor, g, count, g ? groups.indexOf(g) : -1, groups.length);
  if (r !== null) afterGroupChange(r || g?.name || null, g?.name);
}

/** Nach einer Gruppenänderung neu laden; die Auswahl in der Seitenleiste folgt einer umbenannten Gruppe. */
async function afterGroupChange(name: string | null, from?: string) {
  const followed = filter.kind === "group" && filter.name === from;
  await reload();
  if (followed && name && from && !groups.some((g) => g.name === from) && groups.some((g) => g.name === name)) {
    filter = { kind: "group", name };
    render();
  }
  if (document.querySelector("dialog[open]")) return;
  const navs = [...$("nav").querySelectorAll<HTMLElement>(".nav-item[data-group]")];
  (navs.find((n) => n.dataset.group === name) ?? navs[0])?.focus();
}
addEventListener("sesam:groups-changed", (e) => {
  const d = (e as CustomEvent<{ from?: string; to?: string }>).detail;
  afterGroupChange(d.to ?? null, d.from);
});
initGroups();

function renderDetails() {
  const c = items.find((x) => x.id === selected);
  const aside = $("details");
  aside.hidden = !c;
  if (!c) return;
  const fact = (k: string, v: string) => el("div", {}, el("dt", {}, k), el("dd", {}, v));
  const btn = (label: string, cls: string, on: () => void, disabled = false) => {
    const b = el("button", { type: "button", class: cls }, label) as HTMLButtonElement;
    b.disabled = disabled;
    b.onclick = on;
    return b;
  };
  const closeBtn = el("button", { type: "button", class: "detail-close", "aria-label": "Details schliessen", title: "Details schliessen" }) as HTMLButtonElement;
  if (isPhone) closeBtn.setAttribute("aria-label", "Zurück");
  closeBtn.innerHTML = isPhone ? `${ICON.navBack}<span>${filter.kind === "all" ? "Alle" : filterTitle()}</span>` : ICON.close;
  closeBtn.onclick = () => setDetails(false);
  // Grosser Knopf = Standardansicht der Verbindung (sonst die erste, die es gibt); die anderen beiden darunter.
  const wake = reachOf.get(c.id) === null && !!c.mac;
  const has = { desktop: !!desktopProtocol(c), shell: !!c.sshPort, files: !!filesProtocol(c) };
  const VIEWS = ["desktop", "shell", "files"] as const;
  const main = mainView(c);
  const door = (v: (typeof VIEWS)[number], big: boolean) => {
    const cls = big && !wake ? "primary" : "";
    if (v === "desktop" && !has.desktop && c.sshPort) return btn("Desktop freischalten …", cls, () => unlock(c));
    const label = { desktop: "Desktop", shell: "Shell", files: "Dateien" }[v];
    return btn(big ? `${label} öffnen` : label, cls, () => open(c, v), !has[v]);
  };
  aside.replaceChildren(
    closeBtn,
    el("div", { class: "detail-title" }, c.name),
    el("div", { class: "sub" }, c.group || "Ohne Gruppe"),
    el(
      "dl",
      {},
      fact("Adresse", c.address),
      fact("Benutzer", c.user || "–"),
      fact("Desktop", desktopProtocol(c) === "rdp" ? `RDP · ${c.rdpPort}` : c.vncPort ? `VNC · ${c.vncPort}` : "aus"),
      fact("Shell", c.sshPort ? `SSH · ${c.sshPort}` : "aus"),
      fact("Dateien", filesProtocol(c) === "ftp" ? `${ftpLabel(c)} · ${c.ftpPort}` : c.sshPort ? `SFTP · ${c.sshPort}` : "aus"),
      fact("Anmeldung", c.hasPassword || c.hasKey || c.hasVncPassword || c.hasRdpPassword || c.credentialId || c.rdpCredentialId || c.vncCredentialId ? "Im Tresor" : "Keine gespeichert"),
      fact("Schlüssel", c.hasKey ? "Im Tresor" : "–"),
      ...healthFacts(c.id).map(([k, v]) => fact(k, v)),
    ),
    ...(wake ? [btn("Aufwecken und verbinden", "primary", () => void wakeAndOpen(c))] : []),
    door(main, true),
    el("div", { class: "pair" }, ...VIEWS.filter((v) => v !== main).map((v) => door(v, false))),
    btn(isPhone ? "Bearbeiten" : "Bearbeiten …", "plain detail-edit", () => edit(c)),
    ...(c.sshPort ? [btn(healthOf(c.id) ? "Zustand erneut prüfen" : "Zustand prüfen", "plain", () => void fleetHealth([c]))] : []),
    // Das Setup-Script richtet GNOME Remote Desktop ein: nur für Linux-Ziele oder unbekanntes System anbieten.
    ...(c.sshPort && desktopProtocol(c) && !["windows", "macos"].includes(c.os ?? "") ? [btn("RDP auf Zielrechner einrichten …", "plain", () => runOnTarget(c))] : []),
  );
}

/** Verbindung auf eine Gruppe (Seitenleiste) ziehen = Gruppe wechseln. «Alle» = ohne Gruppe.
 *  Eigene Zeiger-Logik, weil Tauri HTML-Drag&Drop für Systemdateien abfängt. */
function dragCard(e: PointerEvent, card: HTMLElement, c: Connection) {
  pointerDrag(
    e,
    card,
    c.name,
    (m) => {
      const t = document.elementFromPoint(m.clientX, m.clientY)?.closest<HTMLElement>(".nav-item[data-group]");
      return t ? { el: t, cls: "drop" } : null;
    },
    async (hit) => {
      const group = hit?.el.dataset.group;
      if (group === undefined || group === c.group) return;
      try {
        await api.save({ ...c, group }, {});
        reload();
      } catch (err) {
        tell("Nicht verschoben", String(err));
      }
    },
  );
}

/** Gruppe in der Seitenleiste ziehen = Reihenfolge ändern (Tastatur: Kontextmenü «Nach oben/unten»). */
function dragGroup(e: PointerEvent, item: HTMLElement, name: string) {
  pointerDrag(
    e,
    item,
    name,
    (m) => {
      const t = document.elementFromPoint(m.clientX, m.clientY)?.closest<HTMLElement>(".nav-item[data-group]");
      if (!t?.dataset.group || t === item) return null;
      const r = t.getBoundingClientRect();
      return { el: t, cls: m.clientY < r.top + r.height / 2 ? "insert-before" : "insert-after" };
    },
    async (hit) => {
      if (!hit) return;
      const names = groups.map((g) => g.name);
      const target = hit.el.dataset.group!;
      const before = hit.cls === "insert-before" ? target : (names[names.indexOf(target) + 1] ?? null);
      if (await moveGroupBefore(name, before)) afterGroupChange(name);
    },
  );
}

/** Eigene Zeiger-Logik für Ziehen und Ablegen; `pick` liefert das Ziel unter dem Zeiger und dessen Markierung. */
function pointerDrag(
  e: PointerEvent,
  src: HTMLElement,
  label: string,
  pick: (m: PointerEvent) => { el: HTMLElement; cls: string } | null,
  drop: (hit: { el: HTMLElement; cls: string } | null) => void,
) {
  if (e.button !== 0) return;
  const [sx, sy] = [e.clientX, e.clientY];
  let ghost: HTMLElement | null = null;
  let hit: { el: HTMLElement; cls: string } | null = null;
  const move = (m: PointerEvent) => {
    if (!ghost && Math.hypot(m.clientX - sx, m.clientY - sy) < 6) return;
    if (!ghost) {
      src.setPointerCapture(m.pointerId);
      ghost = el("div", { class: "drag-ghost" }, label);
      document.body.append(ghost);
    }
    ghost.style.transform = `translate(${m.clientX + 12}px, ${m.clientY + 8}px)`;
    const h = pick(m);
    if (h?.el !== hit?.el || h?.cls !== hit?.cls) {
      hit?.el.classList.remove(hit.cls);
      hit = h;
      hit?.el.classList.add(hit.cls);
    }
  };
  const ac = new AbortController();
  // iPad bricht Berührungen mit pointercancel ab (Geste, Scrollen): aufräumen, nicht ablegen.
  const up = (u: PointerEvent) => {
    ac.abort();
    if (!ghost) return;
    ghost.remove();
    hit?.el.classList.remove(hit.cls);
    if (u.type !== "pointerup") return;
    // Nach dem Ziehen keinen Klick auslösen
    src.addEventListener("click", (ev) => ev.stopImmediatePropagation(), { capture: true, once: true });
    drop(hit);
  };
  src.addEventListener("pointermove", move, { signal: ac.signal });
  for (const t of ["pointerup", "pointercancel", "lostpointercapture"] as const) src.addEventListener(t, up, { signal: ac.signal });
}

/** Kontextmenü einer Verbindung in der Bibliothek. */
async function cardMenu(anchor: HTMLElement, c: Connection) {
  // Aufbau (Runde 17): Öffnen · Verbindung · Hilfe · Neu und Verknüpfungen · Löschen. Nur was geht, jeder Eintrag mit Symbol.
  const doors: [Connection["defaultView"], string, string, boolean][] = [
    ["desktop", ICON.desktop, "Desktop", !!desktopProtocol(c)],
    ["shell", ICON.shell, "Shell", !!c.sshPort],
    ["files", ICON.folder, "Dateien", !!filesProtocol(c)],
  ];
  const usable = doors.filter((d) => d[3]);
  const same = items.filter((x) => x.id !== c.id && x.address.trim().toLowerCase() === c.address.trim().toLowerCase());
  const v = await openMenu(anchor, [
    ...usable.map(([view, icon, label]) => ({ value: `open:${view}`, label: `${label} öffnen`, icon })),
    ...(c.sshPort && !desktopProtocol(c) ? [{ value: "unlock", label: "Desktop freischalten …", icon: ICON.key }] : []),
    { value: "edit", label: "Bearbeiten …", icon: ICON.rename, separator: true },
    { value: "fav", label: favs.has(c.id) ? "Aus den Favoriten entfernen" : "Zu den Favoriten", icon: ICON.star },
    { value: "copy", label: "Adresse kopieren", icon: ICON.copy },
    ...(c.sshPort ? [{ value: "health", label: "Zustand prüfen", icon: ICON.health }] : []),
    { value: "aid", label: "Erste Hilfe …", icon: ICON.question, separator: true },
    { value: "same", label: "Neue Verbindung zum gleichen Gerät …", icon: ICON.plus, separator: true },
    ...same.map((x) => ({ value: `merge:${x.id}`, label: `«${x.name}» hier übernehmen …`, icon: ICON.compare })),
    // Verknüpfungen auf dem Schreibtisch gibt es nur auf Computern.
    ...(isMobile || !usable.length ? [] : [{ value: "lnk", label: isMac ? "Verknüpfung auf dem Schreibtisch …" : "Verknüpfung auf dem Desktop …", icon: ICON.link }]),
    { value: "delete", label: "Löschen …", icon: ICON.trash, separator: true },
  ]);
  if (!v) return;
  const [cmd, arg] = v.split(":");
  if (cmd === "merge") return void mergeInto(c, items.find((x) => x.id === arg)!);
  if (cmd === "open") open(c, arg as Connection["defaultView"]);
  if (cmd === "fav") toggleFav(c.id);
  if (cmd === "edit") edit(c);
  if (cmd === "copy") void api.clipWrite(c.address);
  if (cmd === "health") void fleetHealth([c]);
  if (cmd === "delete") void removeConn(c);
  // Gleiches Gerät: Adresse, Gruppe und Benutzer übernehmen, Dienste wählt man neu.
  if (cmd === "same") edit({ ...blank(), group: c.group, address: c.address, user: c.user, os: c.os, mac: c.mac }, true);
  if (cmd === "aid") firstAid(c, null);
  if (cmd === "unlock") unlock(c);
  if (cmd === "lnk") {
    // Ein Eintrag im Hauptmenü, die Dienste erst danach: hält das Menü kurz genug für kleine Fenster.
    const view = usable.length === 1 ? usable[0][0] : await openMenu(anchor, usable.map(([v, icon, label]) => ({ value: v!, label, icon })));
    if (!view) return;
    invoke<string>("create_shortcut", { id: c.id, view })
      .then((p) => tell("Verknüpfung erstellt", p))
      .catch((e) => tell("Verknüpfung nicht erstellt", String(e)));
  }
}

/** Desktop auf einem Gerät mit nur SSH einschalten; danach Bibliothek neu laden und auf Wunsch gleich öffnen. */
function unlock(c: Connection) {
  void unlockDesktop(c, async (x, openNow) => {
    await reload();
    const y = items.find((i) => i.id === x.id);
    if (openNow && y && desktopProtocol(y)) open(y, "desktop");
  });
}

/** Erste Hilfe für `c`; die Leiste «Verbindung getrennt» eines Tabs ruft sie mit `sesam:first-aid` auf. */
function firstAid(c: Connection, service: Service | null) {
  openFirstAid(c, service, {
    edit: (x) => edit(x),
    wake: (x) => void wakeAndOpen(x),
    connect: (x, svc) => open(x, svc === "ssh" ? "shell" : svc === "ftp" ? "files" : "desktop"),
  });
}
addEventListener("sesam:first-aid", (e) => {
  const { id, view } = (e as CustomEvent<{ id: string; view: "desktop" | "shell" | "files" }>).detail;
  const c = items.find((x) => x.id === id);
  if (c) firstAid(c, serviceOf(c, view));
});

/** `source` geht in `target` auf: dessen fehlende Dienste und Zugangsdaten kommen dazu, der Eintrag verschwindet. */
async function mergeInto(target: Connection, source: Connection) {
  const svc = (x: Connection) => services(x).join(", ") || "keine Dienste";
  if (!(await ask(`«${source.name}» übernehmen?`, `«${target.name}» (${svc(target)}) bekommt die Dienste von «${source.name}» (${svc(source)}), die ihm fehlen; «${source.name}» verschwindet danach aus der Bibliothek. Vorher legt Sesam eine Sicherung der Bibliothek an.`, "Zusammenführen"))) return;
  try {
    tell("Zusammengeführt", await api.libraryMerge(target.id, source.id));
    reload();
  } catch (e) {
    tell("Nicht zusammengeführt", String(e));
  }
}

/** sesam://open?id=…&view=… (Desktop-Verknüpfung) */
function handleLink(url: string) {
  try {
    const u = new URL(url);
    if (u.protocol !== "sesam:") return;
    // Dock-Menü, Sprungliste: sesam://new, sesam://quick
    if (u.host === "new" || u.host === "quick") return command(u.host);
    // Arbeitsbereich aus Dock-Menü, Sprungliste oder Kurzbefehl: sesam://workspace?name=…
    if (u.host === "workspace") {
      const w = workspaces.find((x) => x.name === u.searchParams.get("name"));
      return w ? void runWorkspace(w) : tell("Arbeitsbereich nicht gefunden", "Die Verknüpfung zeigt auf einen Arbeitsbereich, den es nicht mehr gibt.");
    }
    const id = u.searchParams.get("id");
    const view = (u.searchParams.get("view") ?? "") as Connection["defaultView"];
    const c = items.find((x) => x.id === id);
    if (!c) return tell("Verbindung nicht gefunden", "Die Verknüpfung zeigt auf eine Verbindung, die es nicht mehr gibt.");
    open(c, ["desktop", "shell", "files"].includes(view) ? view : mainView(c));
  } catch {
    /* kein gültiger Link */
  }
}

/** Standardansicht, sonst die erste, die die Verbindung hat (Desktop kann ausgeschaltet sein). */
function mainView(c: Connection): Connection["defaultView"] {
  const has = { desktop: !!desktopProtocol(c), shell: !!c.sshPort, files: !!filesProtocol(c) };
  return has[c.defaultView] ? c.defaultView : (["desktop", "shell", "files"] as const).find((v) => has[v]) ?? "desktop";
}
function open(c: Connection, view: Connection["defaultView"]) {
  openTab(c, view);
}

initTabs({ desktop: desktopTab, shell: shellTab, files: filesTab }, () => reload());
// Abgekoppeltes Fenster: nur die übergebene Sitzung, keine Bibliothek.
if (detachedWindow) {
  document.body.classList.add("detached");
  if (!takeOver(detachToken)) void import("@tauri-apps/api/window").then((w) => w.getCurrentWindow().destroy());
}

// ---------- Sheet «Verbindung bearbeiten» ----------

/** Reiter oben im Formular: je Abschnitt (h3.sec) eine Seite, damit nichts lange scrollt. */
const sectionTabs = document.createElement("div");
sectionTabs.className = "segmented sheet-tabs span";
sectionTabs.setAttribute("role", "tablist");
{
  const form = document.getElementById("editor-form")!;
  let sec = "";
  for (const n of [...form.children] as HTMLElement[]) {
    if (n.matches("h3.sec")) {
      sec = deText(n);
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "tab");
      b.textContent = sec;
      b.dataset.sec = sec; // deutscher Name als Schlüssel, die Beschriftung kann übersetzt sein
      b.onclick = () => showSection(b.dataset.sec!);
      sectionTabs.append(b);
      n.hidden = true; // Titel steckt im Reiter
    } else if (sec && !n.matches(".actions, #editor-error")) n.dataset.sec = sec;
  }
  document.getElementById("editor-nav")!.replaceWith(sectionTabs); // Reiter und «Option suchen» in einer Leiste
}
function showSection(name: string) {
  for (const b of sectionTabs.children) b.setAttribute("aria-selected", String((b as HTMLElement).dataset.sec === name));
  for (const n of document.querySelectorAll<HTMLElement>("#editor-form > [data-sec]")) n.classList.toggle("sec-hidden", n.dataset.sec !== name);
}

const dlg = $<HTMLDialogElement>("editor");
const form = $<HTMLFormElement>("editor-form");
let editing: Connection | null = null;

const blank = (): Connection => ({
  id: crypto.randomUUID(),
  name: "",
  group: filter.kind === "group" ? filter.name : "",
  address: "",
  vncPort: null,
  rdpPort: 3389,
  rdpDomain: "",
  rdpUser: "",
  rdpTarget: "",
  rdpSessionUser: "",
  desktopProtocol: "rdp",
  sshPort: 22,
  user: "",
  defaultView: "desktop",
  orientation: "landscape",
  sharedClipboard: true,
  playAudio: true,
  rdpMicrophone: false,
  os: "",
  customThumb: false,
  credentialId: null,
  rdpCredentialId: null,
  vncCredentialId: null,
  gatewayCredentialId: null,
  sharedFolder: "",
  skipCertCheck: false,
  sshTunnel: false,
  persistShell: "",
  rdpNoNtlm: false,
  rdpLoginScreen: false,
  rdpWebauthn: true,
  rdpEntra: false,
  rdpKdc: "",
  rdpGateway: "",
  rdpGatewayUser: "",
  fitToWindow: true,
  hasPassword: false,
  hasVncPassword: false,
  hasRdpPassword: false,
  hasGatewayPassword: false,
  hasKey: false,
  fileTransfer: "auto",
  ftpPort: null,
  ftpSecurity: "explicit",
  vncQuality: "balanced",
  ftpActive: false,
  filesVia: "ssh",
  sshLegacy: false,
  sshKeepalive: 0,
  sshCompression: false,
  forwards: [],
  jumpHost: "",
  mac: "",
  sshAgent: false,
  agentForward: false,
  lastUsed: null,
});

/** Neue Verbindung: nach der Eingabe der Adresse nachsehen, welche Dienste antworten, und die Schalter vorschlagen,
 *  solange niemand sie selbst umgestellt hat. Nur Verbindungsaufbau, je Port 0,8 s, nichts Aggressives. */
let probeTimer = 0;
let servicesTouched = false;
const probeAddress = () => {
  clearTimeout(probeTimer);
  const f = form.elements as unknown as Record<string, HTMLInputElement>;
  const addr = f.address.value.trim();
  $("probe-note").textContent = "";
  if (!editing || items.some((x) => x.id === editing!.id) || servicesTouched || !/^[\w.:-]+$/.test(addr)) return;
  probeTimer = window.setTimeout(async () => {
    $("probe-note").textContent = "Suche Dienste …";
    const ports = ["sshPort", "rdpPort", "vncPort", "ftpPort"].map((n) => Number(f[n].value)).filter((p) => p > 0);
    const open = await api.probeServices(addr, ports).catch(() => null);
    if (f.address.value.trim() !== addr || servicesTouched) return;
    if (!open) return void ($("probe-note").textContent = "");
    const has = (n: string, std: number) => open.includes(Number(f[n].value) || std);
    const found: [string, string, boolean][] = [["sshOn", "SSH", has("sshPort", 22)], ["rdpOn", "RDP", has("rdpPort", 3389)], ["vncOn", "VNC", has("vncPort", 5900)], ["ftpOn", "FTP", has("ftpPort", 21)]];
    if (!found.some(([, , on]) => on)) return void ($("probe-note").textContent = "Keine Dienste gefunden; bitte unten selbst einschalten.");
    for (const [n, , on] of found) {
      f[n].checked = on;
      f[n].dispatchEvent(new Event("change"));
    }
    servicesTouched = false; // die Änderung oben stammt von Sesam, nicht vom Benutzer
    $("probe-note").textContent = `Erkannt: ${found.filter(([, , on]) => on).map(([, l]) => l).join(", ")}`;
  }, 700);
};
(form.elements.namedItem("address") as HTMLInputElement).addEventListener("input", probeAddress);
for (const n of ["vncOn", "rdpOn", "sshOn", "ftpOn"]) (form.elements.namedItem(n) as HTMLInputElement).addEventListener("change", (e) => e.isTrusted && (servicesTouched = true));

function edit(c: Connection | null, asNew = false) {
  const isNew = !c || asNew;
  editing = c ?? blank();
  servicesTouched = false;
  $("probe-note").textContent = "";
  const f = form.elements as unknown as Record<string, HTMLInputElement>;
  $("editor-title").textContent = isNew ? "Neue Verbindung" : "Verbindung bearbeiten";
  f.name.value = editing.name;
  f.group.value = editing.group;
  f.address.value = editing.address;
  f.vncOn.checked = editing.vncPort !== null;
  f.vncPort.value = String(editing.vncPort ?? 5900);
  f.rdpOn.checked = editing.rdpPort !== null;
  f.rdpPort.value = String(editing.rdpPort ?? 3389);
  f.rdpDomain.value = editing.rdpDomain;
  f.rdpUser.value = editing.rdpUser ?? "";
  (formEls.namedItem("rdpTarget") as HTMLSelectElement).value = editing.rdpTarget ?? "";
  rdpTargetMenu.sync();
  f.rdpSessionUser.value = editing.rdpSessionUser ?? "";
  $("rdp-check-result").textContent = "";
  f.rdpOwn.checked = editing.hasRdpPassword || !!editing.rdpUser || !!editing.rdpCredentialId;
  f.vncOwn.checked = editing.hasVncPassword || !!editing.vncCredentialId;
  document.querySelector<HTMLDetailsElement>(".rdp-adv")!.open = false;
  syncRdpTarget();
  f.rdpPassword.value = "";
  form.querySelector<HTMLInputElement>(`[name=desktopProtocol][value=${editing.desktopProtocol}]`)!.checked = true;
  f.sshOn.checked = editing.sshPort !== null;
  f.sshPort.value = String(editing.sshPort ?? 22);
  f.ftpOn.checked = editing.ftpPort !== null;
  f.ftpPort.value = String(editing.ftpPort ?? 21);
  f.ftpSecurity.value = editing.ftpSecurity ?? "explicit";
  ftpSecurityMenu.sync();
  f.vncQuality.value = editing.vncQuality || "balanced";
  vncQualityMenu.sync();
  form.querySelector<HTMLInputElement>(`[name=ftpMode][value=${editing.ftpActive ? "active" : "passive"}]`)!.checked = true;
  form.querySelector<HTMLInputElement>(`[name=filesVia][value=${editing.filesVia ?? "ssh"}]`)!.checked = true;
  f.user.value = editing.user;
  f.keyMode.value = editing.hasKey ? "keep" : "none";
  keyModeMenu.sync();
  f.key.value = "";
  f.password.value = "";
  f.vncPassword.value = "";
  clearing.clear();
  showPwHint("vnc-pw", editing.hasVncPassword, "Nur bei klassischem VNC ohne Benutzername.");
  showPwHint("rdp-pw", editing.hasRdpPassword, "Leer = Passwort oben.");
  syncDesktopRow();
  showPwHint("pw", editing.hasPassword, "");
  f.sharedClipboard.checked = editing.sharedClipboard;
  f.playAudio.checked = editing.playAudio;
  f.rdpMicrophone.checked = !!editing.rdpMicrophone;
  f.sharedFolder.value = editing.sharedFolder;
  f.skipCertCheck.checked = editing.skipCertCheck;
  f.sshTunnel.checked = !!editing.sshTunnel;
  f.persistShell.checked = editing.persistShell === "tmux";
  (form.elements.namedItem("os") as HTMLSelectElement).value = editing.os ?? "";
  fillCreds(editing.credentialId ?? null);
  for (const p of svcPickers) void p.fill(editing[p.name] ?? null);
  osMenu.sync();
  pendingThumb = null;
  clearThumb = false;
  $("thumb-name").textContent = editing.customThumb ? "Eigenes Bild" : "Letzter Desktop";
  renderThumb($("thumb-preview"), editing);
  showSection("Allgemein");
  f.rdpNoNtlm.checked = editing.rdpNoNtlm;
  f.rdpLoginScreen.checked = !!editing.rdpLoginScreen;
  f.rdpWebauthn.checked = editing.rdpWebauthn !== false;
  // iPad/iPhone: Apps erreichen keine Sicherheitsschlüssel und kein Windows Hello (docs/plattformen.md).
  f.rdpWebauthn.closest("label")!.hidden = isMobile;
  f.rdpEntra.checked = !!editing.rdpEntra;
  f.rdpKdc.value = editing.rdpKdc;
  f.rdpGateway.value = editing.rdpGateway;
  f.rdpGatewayUser.value = editing.rdpGatewayUser;
  f.gatewayPassword.value = "";
  showPwHint("gw-pw", editing.hasGatewayPassword, "Nur mit eigenem Gateway-Benutzer.");
  f.fileTransfer.value = editing.fileTransfer ?? "auto";
  fileTransferMenu.sync();
  f.sshKeepalive.value = editing.sshKeepalive ? String(editing.sshKeepalive) : "";
  f.sshCompression.checked = editing.sshCompression;
  f.sshLegacy.checked = editing.sshLegacy;
  f.forwards.value = (editing.forwards ?? []).join("\n");
  f.sshAgent.checked = editing.sshAgent;
  f.agentForward.checked = editing.agentForward;
  // Sprungserver: andere Verbindungen mit SSH.
  const self = editing.id;
  jumpHost.replaceChildren(
    el("option", { value: "" }, "Keiner, direkt verbinden"),
    ...items.filter((x) => x.id !== self && x.sshPort).map((x) => el("option", { value: x.id }, `${x.name} (${x.address})`)),
  );
  jumpHost.value = editing.jumpHost ?? "";
  f.mac.value = editing.mac ?? "";
  jumpHostMenu.sync();
  f.fitToWindow.checked = editing.fitToWindow;
  form.querySelector<HTMLInputElement>(`[name=orientation][value=${editing.orientation}]`)!.checked = true;
  form.querySelector<HTMLElement>(".touch-only")!.hidden = !isTouch();
  form.querySelector<HTMLInputElement>(`[name=touchMode][value=${editing.touchMode || "touchpad"}]`)!.checked = true;
  form.querySelector<HTMLInputElement>(`[name=defaultView][value=${editing.defaultView}]`)!.checked = true;
  $("key-row").hidden = true;
  $("editor-delete").hidden = isNew;
  $("editor-error").textContent = "";
  ($("editor-search") as HTMLInputElement).value = "";
  findOption("");
  markChanged();
  dlg.showModal();
}

const sections = [...form.querySelectorAll<HTMLElement>("h3.sec")];

/** «Option suchen»: sucht über alle Reiter; zeigt die Treffer unter ihren Bereichstiteln, alles andere aus. */
function findOption(q: string) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const items = form.querySelectorAll<HTMLElement>(":scope > label, :scope > .row:not(.actions), :scope > details, fieldset label, fieldset .row, fieldset details");
  for (const el of items) el.classList.toggle("find-hide", !!words.length && !words.every((w) => (el.textContent ?? "").toLowerCase().includes(w)));
  for (const fs of form.querySelectorAll<HTMLElement>("fieldset")) {
    // Trifft der Titel des Dienstes, bleibt alles darin sichtbar.
    const head = words.length && words.every((w) => (fs.querySelector("legend")?.textContent ?? "").toLowerCase().includes(w));
    if (head) for (const el of fs.querySelectorAll(".find-hide")) el.classList.remove("find-hide");
    fs.classList.toggle("find-hide", !!words.length && !head && !fs.querySelector("label:not(.find-hide), .row:not(.find-hide)"));
  }
  for (const h of sections) {
    let any = false;
    for (let el = h.nextElementSibling; el && !el.matches("h3.sec, .actions, #editor-error"); el = el.nextElementSibling)
      any ||= !el.classList.contains("find-hide") && !(el as HTMLElement).hidden && !el.matches("datalist");
    h.hidden = !words.length || !any;
  }
  form.classList.toggle("finding", !!words.length);
  $("editor-nofind").hidden = !words.length || sections.some((h) => !h.hidden);
}
$("editor-search").addEventListener("input", (e) => findOption((e.target as HTMLInputElement).value));

/** Grüner Punkt an Schaltern und Auswahlen, die vom Standard einer neuen Verbindung abweichen. */
function markChanged() {
  const base = blank() as unknown as Record<string, unknown>;
  for (const el of form.querySelectorAll<HTMLElement>("label.option, .row")) {
    const inp = el.querySelector<HTMLInputElement>("input[name]");
    const k = inp?.name;
    if (!inp || !k || !(k in base)) continue;
    const v = inp.type === "checkbox" ? inp.checked !== !!base[k] : inp.type === "radio" ? (form.querySelector<HTMLInputElement>(`[name=${k}]:checked`)?.value ?? "") !== String(base[k] ?? "") : false;
    el.classList.toggle("changed", v);
  }
}
form.addEventListener("change", markChanged);

/** Gespeicherte Passwörter, die beim Sichern entfernt werden (Feldname). */
const clearing = new Set<string>();

function showPwHint(prefix: "pw" | "vnc-pw" | "rdp-pw" | "gw-pw", stored: boolean, emptyText: string) {
  const field = ({ pw: "password", "vnc-pw": "vncPassword", "rdp-pw": "rdpPassword", "gw-pw": "gatewayPassword" } as const)[prefix];
  const hint = $(`${prefix}-hint`);
  const btn = $(`${prefix}-clear`);
  hint.textContent = stored ? "Verschlüsselt im Tresor gespeichert. Leer lassen, um es zu behalten." : emptyText;
  btn.hidden = !stored;
  btn.onclick = () => {
    clearing.add(field);
    hint.textContent = "Wird beim Sichern entfernt.";
    btn.hidden = true;
  };
}

/** «Desktop über» nur zeigen, wenn VNC und RDP beide an sind; «Dateien über» bei SSH und FTP. */
function syncDesktopRow() {
  const on = (n: string) => (form.elements.namedItem(n) as HTMLInputElement).checked;
  $("desktop-protocol-row").hidden = !(on("vncOn") && on("rdpOn"));
  $("files-via-row").hidden = !(on("sshOn") && on("ftpOn"));
  // Erweitert: nur die Gruppen der Dienste, die diese Verbindung benutzt (sonst stand bei FTP alles zu RDP und SSH da).
  $("rdp-advanced").hidden = !on("rdpOn");
  $("ssh-advanced").hidden = !on("sshOn");
  $("advanced").hidden = !(on("rdpOn") || on("vncOn") || on("ftpOn"));
}
for (const n of ["vncOn", "rdpOn", "sshOn", "ftpOn"]) (form.elements.namedItem(n) as HTMLInputElement).addEventListener("change", syncDesktopRow);
// Implizites FTPS läuft meist auf 990, die anderen auf 21.
ftpSecurity.addEventListener("change", () => {
  const p = formEls.namedItem("ftpPort") as HTMLInputElement;
  if (ftpSecurity.value === "implicit" && p.value === "21") p.value = "990";
  else if (ftpSecurity.value !== "implicit" && p.value === "990") p.value = "21";
});

let pendingThumb: string | null = null;
let clearThumb = false;
$("thumb-menu").onclick = async () => {
  const v = await openMenu($("thumb-menu"), [
    { value: "pick", label: "Eigenes Bild wählen …" },
    { value: "clear", label: "Letzter Desktop (Standard)" },
  ]);
  if (v === "pick") pickThumb();
  if (v === "clear") ((pendingThumb = null), (clearThumb = true), ($("thumb-name").textContent = "Letzter Desktop"));
};
const pickThumb = async () => {
  const f = await pickFolder({ title: tr("Bild für die Verbindung"), filters: [{ name: tr("Bilder"), extensions: ["png", "jpg", "jpeg", "webp"] }] });
  if (typeof f === "string") ((pendingThumb = f), ($("thumb-name").textContent = f.split(/[\\/]/).pop() ?? f));
};

const sharedFolder = form.elements.namedItem("sharedFolder") as HTMLInputElement;
$("share-pick").onclick = async () => {
  const dir = await pickFolder({ directory: true, title: tr("Ordner für das entfernte Laufwerk") });
  if (typeof dir === "string") sharedFolder.value = dir;
};
$("share-clear").onclick = () => (sharedFolder.value = "");
// iPad: keine RDP-Ordnerfreigabe (kein freier Dateizugriff), Karten öffnen per Doppeltippen
if (isMobile) {
  $("share-row").hidden = true;
}

const keyMode = form.elements.namedItem("keyMode") as HTMLSelectElement;
keyMode.addEventListener("change", () => ($("key-row").hidden = keyMode.value !== "import"));
$("key-row").querySelector<HTMLButtonElement>(".key-file")!.onclick = () => void pickKeyFile(form.elements.namedItem("key") as HTMLTextAreaElement, $("editor-error"));
$("editor-cancel").onclick = () => dlg.close();

async function removeConn(c: Connection) {
  if (!(await ask("Verbindung löschen?", `«${c.name}» und die gespeicherten Zugangsdaten werden entfernt.`, "Löschen"))) return;
  try {
    await api.remove(c.id);
    if (selected === c.id) selected = null;
    reload();
  } catch (e) {
    tell("Nicht gelöscht", String(e));
  }
}

$("editor-delete").onclick = async () => {
  if (!editing || !(await ask("Verbindung löschen?", `«${editing.name}» und die gespeicherten Zugangsdaten werden entfernt.`, "Löschen"))) return;
  try {
    await api.remove(editing.id);
    selected = null;
    dlg.close();
    reload();
  } catch (e) {
    $("editor-error").textContent = String(e);
  }
};

form.onsubmit = async (ev) => {
  ev.preventDefault();
  if (!editing) return;
  const fd = new FormData(form);
  const s = (k: string) => String(fd.get(k) ?? "").trim();
  const port = (on: string, k: string) => (fd.get(on) ? Number(s(k)) || null : null);
  const ed = editing;
  const c: Connection = {
    ...editing,
    name: s("name"),
    group: s("group"),
    address: s("address"),
    vncPort: port("vncOn", "vncPort"),
    sshPort: port("sshOn", "sshPort"),
    rdpPort: port("rdpOn", "rdpPort"),
    rdpDomain: s("rdpDomain"),
    rdpUser: fd.get("rdpOwn") ? s("rdpUser") : "",
    rdpTarget: s("rdpTarget") as Connection["rdpTarget"],
    rdpSessionUser: s("rdpTarget") === "session" ? s("rdpSessionUser") : "",
    // Gespeicherte Zugangsdaten pro Dienst (nur wenn der Schalter des Dienstes ein ist).
    rdpCredentialId: fd.get("rdpOwn") ? svcPickers[0].value() : null,
    vncCredentialId: fd.get("vncOwn") ? svcPickers[1].value() : null,
    gatewayCredentialId: svcPickers[2].value(),
    desktopProtocol: (s("desktopProtocol") || "rdp") as Connection["desktopProtocol"],
    user: s("user"),
    sharedClipboard: fd.get("sharedClipboard") !== null,
    playAudio: fd.get("playAudio") !== null,
    rdpMicrophone: fd.get("rdpMicrophone") !== null,
    sharedFolder: s("sharedFolder"),
    skipCertCheck: fd.get("skipCertCheck") !== null,
    sshTunnel: fd.get("sshTunnel") !== null,
    persistShell: fd.get("persistShell") !== null ? "tmux" : "",
    os: s("os") as Connection["os"],
    credentialId: s("credentialId") || null,
    customThumb: pendingThumb ? true : clearThumb ? false : editing.customThumb,
    rdpNoNtlm: fd.get("rdpNoNtlm") !== null,
    rdpLoginScreen: fd.get("rdpLoginScreen") !== null,
    rdpWebauthn: fd.get("rdpWebauthn") !== null,
    rdpEntra: fd.get("rdpEntra") !== null,
    rdpKdc: s("rdpKdc"),
    rdpGateway: s("rdpGateway"),
    rdpGatewayUser: s("rdpGatewayUser"),
    fileTransfer: (s("fileTransfer") || "auto") as Connection["fileTransfer"],
    ftpPort: port("ftpOn", "ftpPort"),
    ftpSecurity: (s("ftpSecurity") || "explicit") as Connection["ftpSecurity"],
    vncQuality: (s("vncQuality") || "balanced") as Connection["vncQuality"],
    ftpActive: s("ftpMode") === "active",
    filesVia: (s("filesVia") || "ssh") as Connection["filesVia"],
    sshKeepalive: Math.max(0, Math.min(3600, Math.round(Number(s("sshKeepalive")) || 0))),
    sshCompression: fd.get("sshCompression") !== null,
    sshLegacy: fd.get("sshLegacy") !== null,
    forwards: s("forwards")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
    jumpHost: s("jumpHost"),
    mac: s("mac").trim().toUpperCase(),
    sshAgent: fd.get("sshAgent") !== null,
    agentForward: fd.get("agentForward") !== null,
    fitToWindow: fd.get("fitToWindow") !== null,
    orientation: s("orientation") as Connection["orientation"],
    touchMode: s("touchMode") as Connection["touchMode"],
    defaultView: s("defaultView") as Connection["defaultView"],
  };
  const keyMode = s("keyMode");
  const sshKey = keyMode === "none" ? "" : keyMode === "import" ? String(fd.get("key") ?? "").trim() + "\n" : undefined;
  if (keyMode === "import" && sshKey!.trim() === "") return void ($("editor-error").textContent = "Bitte den privaten Schlüssel einfügen.");
  // Neuer Wert > «Entfernen» (leerer String löscht im Tresor) > unverändert.
  // Schalter «Eigene Zugangsdaten» aus: gespeichertes Dienst-Passwort entfernen.
  const own: Record<string, string> = { rdpPassword: "rdpOwn", vncPassword: "vncOwn" };
  const secret = (k: string) =>
    own[k] && !fd.get(own[k]) ? ((k === "rdpPassword" ? ed.hasRdpPassword : ed.hasVncPassword) ? "" : undefined) : String(fd.get(k) ?? "") || (clearing.has(k) ? "" : undefined);
  try {
    const saved = await api.save(c, { password: secret("password"), vncPassword: secret("vncPassword"), rdpPassword: secret("rdpPassword"), gatewayPassword: secret("gatewayPassword"), sshKey });
    if (pendingThumb) await invoke("thumb_import", { id: saved.id, file: pendingThumb }).catch((e) => console.warn(e));
    if (pendingThumb || clearThumb) forgetThumb(saved.id);
    selected = saved.id;
    dlg.close();
    reload();
  } catch (e) {
    $("editor-error").textContent = String(e);
  }
};

$("new").onclick = () => edit(null);
addEventListener("sesam:new-connection", (e) => edit({ ...blank(), group: (e as CustomEvent<{ group: string }>).detail.group }, true));
// Freie Fläche der Bibliothek (nicht auf einer Karte oder Zeile): Neue Verbindung, Schnelle Verbindung.
document.querySelector<HTMLElement>("main > section.list")!.addEventListener("contextmenu", async (e) => {
  if ((e.target as Element).closest(".card, tr, button, input, a")) return;
  e.preventDefault();
  const at = Object.assign(document.createElement("span"), { style: `position:fixed;left:${e.clientX}px;top:${e.clientY}px;width:0;height:0` });
  document.body.append(at);
  const v = await openMenu(at, [
    { value: "new", label: "Neue Verbindung …" },
    { value: "quick", label: "Schnelle Verbindung …" },
    { value: "import", label: "Importieren …" },
  ]).finally(() => at.remove());
  if (v) command(v);
});
if (!detachedWindow && !settingsWindow) onOpenUrl((urls) => urls.forEach(handleLink)).catch(() => {});
// Dock-Menü (macOS): Klick kommt als Link direkt von der App, ohne Umweg über das System.
if (!detachedWindow && !settingsWindow) listen<string>("link", (e) => handleLink(e.payload));
if (!detachedWindow && !settingsWindow && !isMobile) updateNotice();
// Abgleich über einen Ordner (Einstellungen › Zugangsdaten): beim Start, kurz nach Änderungen und alle 5 Minuten.
let syncTimer = 0;
const syncSoon = (ms = 8000) => {
  clearTimeout(syncTimer);
  syncTimer = window.setTimeout(async () => {
    try {
      if ((await invoke<[string, boolean] | null>("sync_now"))?.[1]) void reload();
    } catch (e) {
      console.warn("Abgleich:", e);
    }
  }, ms);
};
if (!detachedWindow && !settingsWindow) {
  syncSoon(1500);
  // iPad/iPhone: beim Zurückkehren in den Vordergrund gleich abgleichen (im Hintergrund läuft nichts).
  if (isMobile) document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && syncSoon(500));
  for (const ev of ["sesam:library-changed", "sesam:creds-changed"]) addEventListener(ev, () => syncSoon());
  setInterval(() => syncSoon(0), 5 * 60_000);
}
// Rückfrage des SSH-Servers (keyboard-interactive): Einmalcode, PIN oder Passwort, je Frage ein Dialog.
interface SshAsk { id: number; host: string; user: string; name: string; instructions: string; prompts: [string, boolean][] }
if (!detachedWindow && !settingsWindow) {
  const prompts = new Map<number, AbortController>();
  listen<number>("ssh-prompt-done", ({ payload: id }) => prompts.get(id)?.abort());
  listen<SshAsk>("ssh-prompt", async ({ payload: a }) => {
    const controller = new AbortController();
    prompts.set(a.id, controller);
    const { signal } = controller;
    try {
      if (!a.prompts.length) {
        await ask(a.name, a.instructions, "OK", null, signal);
        return;
      }
      const answers: string[] = [];
      const title = a.name.trim() ? `${a.name} · ${a.user}@${a.host}` : `Anmeldung an ${a.user}@${a.host}`;
      for (const [prompt, echo] of a.prompts) {
        const text = [a.instructions.trim(), prompt.trim()].filter(Boolean).join("\n\n");
        const v = echo ? await askText(title, text, "Anmelden", "", signal) : await askPassword(title, text, "Anmelden", signal);
        if (signal.aborted) return;
        if (v === null) return void api.sshPromptAnswer(a.id, null);
        answers.push(v);
      }
      void api.sshPromptAnswer(a.id, answers);
    } finally {
      prompts.delete(a.id);
    }
  });
}
for (const b of document.querySelectorAll<HTMLElement>("[data-help]")) {
  // Gleiches Fragezeichen wie bei den Feldern; beim RDP-Block die Anleitung zum gewählten Betriebssystem.
  if (b.classList.contains("help-btn")) b.innerHTML = ICON.question;
  b.onclick = () => {
    const f = b.closest("form");
    const v = (n: string) => (f?.elements.namedItem(n) as HTMLSelectElement | null)?.value ?? "";
    openHelp(b.dataset.help === "rdp-gnome" && f ? topicFor({ ...blank(), rdpPort: 3389, vncPort: null, os: v("os"), rdpTarget: v("rdpTarget") } as Connection, "desktop") : b.dataset.help!);
  };
}
listen<string>("help", (e) => openHelp(e.payload));
initTitlebar({ command: (c) => (!detachedWindow || c === "settings") && command(c), tool: runTool, help: openHelp });

// iPhone/iPad: Die Formularleiste (∧ ∨ Fertig) nur in normalen Feldern; fangen Shell oder Desktop die Tasten ab,
// blendet main.mm sie aus (eigene Zusatztasten mit «Tastatur ausblenden»). Antippen einer leeren Stelle schliesst
// die Tastatur eines Formularfelds.
if (isMobile) {
  const capture = (t: EventTarget | null) => t instanceof Element && t.matches(".osk-input, .xterm-helper-textarea");
  let captured = false;
  const report = (on: boolean) => on !== captured && ((captured = on), invoke("key_capture", { on }).catch(() => {}));
  const field = "input, textarea, select, [contenteditable]";
  // Tastatur offen: Tab-Leiste weg (phone.css), sonst sässe sie über der Tastatur
  const typing = (t: EventTarget | null) => t instanceof Element && t.matches(field) && !t.matches("[type=checkbox], [type=radio], [type=range], [type=button], select");
  addEventListener("focusin", (e) => (report(capture(e.target)), document.body.classList.toggle("kbd-open", typing(e.target))));
  addEventListener("focusout", (e) => !e.relatedTarget && (report(false), document.body.classList.remove("kbd-open")));
  addEventListener("touchend", (e) => {
    const a = document.activeElement;
    if (!(a instanceof HTMLElement) || !a.matches(field) || capture(a)) return;
    const t = e.target instanceof Element ? e.target : null;
    if (!t?.closest(`${field}, label, button, a, [role=button], [role=option], [role=tab]`)) a.blur();
  }, { passive: true });
}
applyAppearance();
$("open-settings").onclick = () => openSettings();
// Befehle aus dem App-Menü und Tastenkürzel
const quick = initQuick((c) => edit({ ...c, id: crypto.randomUUID(), name: c.address }, true));
$("empty-new").onclick = () => edit(null);
initTerminal();
setLibrary(() => items);
const palette = initPalette(() => [
  ...jumpCommands(),
  ...items.flatMap((c) => connectionCommands(c, open, { desktop: !!desktopProtocol(c), files: !!filesProtocol(c) })),
  { label: "Neue Verbindung …", keywords: "hinzufügen anlegen", run: () => $("new").click() },
  { label: "Schnelle Verbindung …", hint: keyLabel("Strg+K"), keywords: "einmalig quick", run: () => $("quick").click() },
  { label: "Importieren …", keywords: "ssh config rdp netzwerk bonjour mdns suchen übernehmen", run: () => void openImport() },
  ...(isMobile ? [] : [{ label: "Neues Terminal", hint: keyLabel("Strg+T"), keywords: "shell konsole powershell", run: () => void openTerminal() }]),
  { label: "Einstellungen", hint: keyLabel("Strg+,"), keywords: "optionen", run: () => void openSettings() },
  { label: "Zugangsdaten …", keywords: "passwort schlüssel ssh-key verwaltung anmeldung", run: () => void openSettings("creds") },
  { label: "Berechtigungen einrichten …", keywords: "freigabe datenschutz lokales netzwerk bedienungshilfen eingabeüberwachung", run: () => void openPermissions() },
  { label: "Bibliothek anzeigen", keywords: "übersicht verbindungen", run: () => runTool("Bibliothek") },
  { label: "Vorheriger Tab", keywords: "sitzung wechseln", run: () => runTool("Vorheriger Tab") },
  { label: "Nächster Tab", keywords: "sitzung wechseln", run: () => runTool("Nächster Tab") },
  ...workspaces.map((w) => ({ label: `Arbeitsbereich: ${w.name}`, hint: `${w.tabs.length} Tabs`, keywords: "workspace anordnung öffnen", run: () => void runWorkspace(w) })),
  { label: "Shell-Gedächtnis durchsuchen …", keywords: "verlauf ausgabe befehl suchen history erinnern", run: () => openRecall() },
  { label: "Zustand aller Server prüfen", keywords: "health last platte updates neustart überwachung", run: () => void fleetHealth(sshIn(null)) },
  { label: "Befehl auf mehreren Servern …", keywords: "alle gruppe parallel ausführen vergleich", run: () => openMulti(filter.kind === "all" ? sshIn(null) : shown.filter((c) => c.sshPort), filter.kind === "all" ? "Befehl auf allen Servern" : `Befehl auf «${filterTitle()}»`) },
  { label: "Tabs als Arbeitsbereich sichern …", keywords: "workspace anordnung merken speichern", run: () => void saveWorkspace() },
  { label: "Alle Tabs …", hint: keyLabel("Strg+Umschalt+A"), keywords: "sitzungen übersicht suchen wechseln", run: () => setTimeout(() => palette.open(tabCommands, "Tab suchen …")) },
  { label: "Vollbild", hint: "F11", keywords: "ansicht", run: () => runTool("Vollbild") },
  ...(isMobile ? [] : [{ label: "Sitzung in eigenem Fenster öffnen", keywords: "abkoppeln", run: () => runTool("Abkoppeln") }]),
  { label: "Sitzung ins Hauptfenster zurück", keywords: "andocken", run: () => runTool("Andocken") },
  { label: "Sitzung minimieren", keywords: "läuft weiter", run: () => runTool("Minimieren") },
  { label: "Sitzung trennen", keywords: "schliessen beenden", run: () => runTool("Trennen") },
  { label: "Über Sesam Remote", keywords: "version info", run: () => void openSettings("about") },
  { label: "Website von Sesam Remote", keywords: "sesam-remote.app internet download neuigkeiten", run: () => void openWebsite() },
  { label: "Was ist neu in dieser Version", keywords: "versionshinweise neuigkeiten changelog", run: () => openLink(LINKS.news()) },
  { label: "Fehler melden oder Idee teilen", keywords: "github issue feedback rückmeldung", run: () => openLink(LINKS.issue("")) },
  { label: "Datenschutzerklärung", keywords: "datenschutz privacy daten", run: () => openLink(LINKS.privacy) },
  { label: "Hilfe zu dieser Ansicht", keywords: "anleitung hilfe", run: () => openHelp("") },
  {
    label: "Diagnose: Tastentest",
    keywords: "windows taste win alt tab hook",
    // Erst das Remote-Bild aktiv machen (Maus darüber), dann starten: drückt Win, Win+R und Alt+Tab und zeigt, wo sie ankamen.
    run: () => {
      (document.querySelector<HTMLCanvasElement>(".desktop-view:not([hidden]) canvas, canvas") ?? undefined)?.focus();
      setTimeout(async () => tell("Tastentest", await invoke<string>("kbhook_selftest")), 1000);
    },
  },
  { label: "Sesam beenden", hint: keyLabel("Alt+F4"), keywords: "schliessen quit", run: () => void invoke("app_exit") },
  ...topics.map((t) => ({ label: `Hilfe: ${t.title}`, keywords: "anleitung", run: () => openHelp(t.id) })),
  ...clipHistory().map((t, i) => ({
    label: `Zwischenablage: ${t.replace(/\s+/g, " ").slice(0, 70)}`,
    hint: i === 0 ? "aktuell" : `vor ${i + 1}.`,
    keywords: "verlauf kopieren einfügen",
    run: () => void api.clipWrite(t),
  })),
], tabCommands);
addEventListener("sesam:all-tabs", () => palette.open(tabCommands, "Tab suchen …"));
initClipHistory();
initFieldHelp(document.getElementById("editor-form")!);
initFieldHelp(document.getElementById("quick-form")!);
const command = (cmd: string) => {
  if (cmd === "settings") openSettings();
  else if (cmd === "about") openSettings("about");
  else if (cmd === "website") void openWebsite();
  else if (cmd === "news") openLink(LINKS.news());
  else if (cmd === "issue") openLink(LINKS.issue(""));
  else if (cmd === "permissions") void openPermissions();
  else if (cmd === "credentials") openSettings("creds");
  else if (cmd === "palette") palette.open();
  else if (cmd === "terminal" && !isMobile) void openTerminal();
  else if (cmd === "new") edit(null);
  else if (cmd === "quick") quick.open();
  else if (cmd === "import") void openImport();
  else if (cmd === "close") closeCommand();
};
/** ⌘W: Hat das Remote-Bild die Tastatur, gehört ⌘W dem Remotecomputer (⌘ ist schon gedrückt und dort angekommen);
 *  sonst aktive Sitzung trennen bzw. schliessen, in der Bibliothek das Fenster schliessen. */
function closeCommand() {
  const canvas = (document.activeElement as HTMLElement | null)?.closest(".desktop")?.querySelector("canvas");
  if (canvas) {
    for (const type of ["keydown", "keyup"]) canvas.dispatchEvent(new KeyboardEvent(type, { code: "KeyW", key: "w", metaKey: true, bubbles: true }));
  } else if (!$("session").hidden) runTool("Trennen") || runTool("Schliessen");
  else void import("@tauri-apps/api/window").then((w) => w.getCurrentWindow().close());
}
// Schnelle Verbindung in die Bibliothek: Name abfragen, Passwort bzw. Schlüssel kommen mit (Tab läuft weiter).
addEventListener("sesam:save-quick", async (e) => {
  const c = (e as CustomEvent<Connection>).detail;
  const name = await askText("In Bibliothek sichern", `Sesam übernimmt Adresse, Benutzer, Port und die eingegebenen Zugangsdaten von ${c.address}. Name in der Bibliothek:`, "Sichern", c.address);
  if (name === null) return;
  try {
    const saved = await api.quickSave(c.id, crypto.randomUUID(), name, filter.kind === "group" ? filter.name : "");
    await reload();
    selected = saved.id;
    render();
    dispatchEvent(new CustomEvent("sesam:quick-saved", { detail: c.id }));
  } catch (err) {
    tell("Nicht gesichert", String(err));
  }
});
// Menübefehle gehen an alle Fenster; nur das aktive reagiert.
listen<string>("cmd", (e) => document.hasFocus() && ((!detachedWindow && !settingsWindow) || e.payload === "settings" || (settingsWindow && e.payload === "close")) && command(e.payload));
listen<string>("tool", (e) => document.hasFocus() && runTool(e.payload));
addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  if (e.key === ",") (e.preventDefault(), command("settings"));
  else if (e.key.toLowerCase() === "n" && !e.shiftKey && !detachedWindow && !settingsWindow && !document.querySelector("dialog[open]")) (e.preventDefault(), command("new"));
});
$("search").addEventListener("input", render);
addEventListener("sesam:library-changed", () => reload());
addEventListener("sesam:creds-changed", () => reload()); // Benutzer aus dem Tresor in den Karten nachführen
addEventListener("sesam:edit-connection", (e) => {
  const c = items.find((x) => x.id === (e as CustomEvent<string>).detail);
  if (c) edit(c);
});
reload();
// Eigenes Einstellungsfenster: nur die Einstellungen zeigen; «Fertig» schliesst das Fenster. Wechsel des Bereichs von aussen.
if (settingsWindow) {
  document.body.classList.add("settings-window");
  void openSettings(settingsWindow);
  $("settings").addEventListener("close", () => void import("@tauri-apps/api/window").then((w) => w.getCurrentWindow().close()));
  listen<string>("settings-tab", (e) => void openSettings(e.payload));
  // Änderungen an Zugangsdaten oder Bibliothek auch im Hauptfenster nachladen.
  for (const ev of ["sesam:creds-changed", "sesam:library-changed"]) addEventListener(ev, () => void emitTo("main", "sesam:sync", ev));
} else if (!detachedWindow) listen<string>("sesam:sync", (e) => dispatchEvent(new CustomEvent(e.payload)));
