import { sshBroadcast } from "./broadcast";
import { dropFiles } from "./dropfiles";
import { locale } from "./i18n";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { SerializeAddon } from "@xterm/addon-serialize";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import "@xterm/xterm/css/xterm.css";
import { api, HOSTKEY_UNKNOWN } from "./api";
import { ask, askHostKey, askText, tell } from "./ui";
import { openMenu } from "./menu";
import { ICON } from "./icons";
import { handoffDone, toolButton, toolSep, type TabCtx, type TabHandle } from "./tabs";
import { createKeyboard, isTouch, termSequence } from "./osk";
import { resolveTheme, saveTermSettings, termSettings, themeFont } from "./termthemes";
import { schemeGallery } from "./schemegallery";
import { localProfile, profileTheme, setProfileTheme } from "./terminal";
import { localNetworkText } from "./ubuntu";
import { keyLabel } from "./titlebar";
import { explain, recorder, remembers, toggleExclude } from "./recall";

const FONT = "'JetBrains Mono Variable', 'Cascadia Mono', 'SF Mono', Menlo, Consolas, monospace";

const joinBroadcast = sshBroadcast();

/** SSH-Shell als Tab. */

export function shellTab(ctx: TabCtx): TabHandle {
  const c = ctx.conn;
  // Lokales Terminal (Pseudo-Verbindung «local:…») oder SSH.
  const local = localProfile(c);
  ctx.setSub(local ? `Lokal · ${local.name} · ${local.cwd || "Benutzerordner"}` : `SSH · ${c.user}@${c.address}:${c.sshPort}`);
  if (local && !local.cwd) void api.localHome().then((h) => ctx.setSub(`Lokal · ${local.name} · ${h}`)).catch(() => {});
  const status = ctx.status;
  status.textContent = "Verbinde …";

  const host = Object.assign(document.createElement("div"), { className: "terminal" });
  ctx.pane.prepend(host);
  const s = termSettings();
  const term = new Terminal({
    cursorBlink: true,
    // Verlauf zum Zurückscrollen (Standard wären 1000 Zeilen); gehaltene Shells schreiben dank tmux-Einstellung auch hierhin.
    scrollback: 10000,
    fontFamily: s.fontFamily || FONT,
    fontSize: s.fontSize,
    theme: resolveTheme(s.theme),
    allowProposedApi: true,
    // Wenn ein Programm die Maus übernimmt (tmux, vim): mit gedrückter ⌥ bzw. Umschalttaste trotzdem normal markieren.
    macOptionClickForcesSelection: true,
  });
  // OSC 52: Programme (tmux mit set-clipboard, vim, ssh-Kopierhilfen) legen Text in die Zwischenablage dieses Rechners.
  // Nur mit «Gemeinsame Zwischenablage» der Verbindung und nur, solange Sesam vorne ist: sonst könnte der Server
  // unbemerkt einen Befehl in die Zwischenablage legen, der später lokal eingefügt wird (security-review-2026-11-11, S-10).
  term.parser.registerOscHandler(52, (data) => {
    const text = osc52Text(data);
    if (text != null && ctx.conn.sharedClipboard !== false && document.hasFocus() && ctx.isActive()) api.clipWrite(text).catch(() => {});
    return true;
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  // Emoji und breite Zeichen richtig breit (Unicode 11), Links mit Strg+Klick im Browser öffnen.
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  // Adressen auf dem Server selbst (localhost:3000 …) öffnet der Türöffner über SSH, alles andere der Browser.
  term.loadAddon(new WebLinksAddon((ev, uri) => (ev.ctrlKey || ev.metaKey) && (!local && localAddress(uri) ? void door(uri) : /^https?:\/\//.test(uri) && void openUrl(uri))));
  const serialize = new SerializeAddon();
  term.loadAddon(serialize);
  term.open(host);
  // GPU-Zeichnung (schneller bei viel Ausgabe); ohne WebGL oder nach Verlust des Kontexts zurück zum Standard.
  // Nur in Chromium (WebView2 unter Windows): in WebKit (macOS, iPad, Linux) sprang die Schrift beim Markieren
  // und der Cursor am «$» war verzerrt (Glyphen aus dem Canvas anders gross als gemessen).
  const chromium = /Chrome\/|Edg\//.test(navigator.userAgent);
  if (chromium) try {
    const gl = new WebglAddon();
    gl.onContextLoss(() => gl.dispose());
    term.loadAddon(gl);
  } catch {}
  if (isTouch()) touchScroll(host);
  // Rollbalken nur zeigen, wenn es Verlauf gibt (sonst stand er als volle Leiste rechts).
  const scrollbarState = () => host.classList.toggle("no-scroll", term.buffer.active.baseY === 0);
  term.onWriteParsed(scrollbarState);
  term.onResize(scrollbarState);
  scrollbarState();

  let sid: string | null = null;
  let generation = 0;
  let opening = true;
  let commandTimer = 0;
  let broadcast: ReturnType<typeof joinBroadcast> | undefined;
  const enc = new TextEncoder();
  // Eingabe vor «verbunden» (Tippen während «Verbinde …», Antworten auf Terminal-Abfragen der ersten Ausgabe) nicht
  // wegwerfen, sondern wie ein echtes Terminal puffern und nach dem Verbinden senden: sonst fehlte oft der erste
  // Buchstabe («sudo» kam als «udo» an).
  let early = ctx.extra?.typed ?? ""; // auch was vor dem Öffnen des Tabs getippt wurde (terminal.ts)
  const rec = recorder(c);
  const send = (text: string) => {
    if (!sid) {
      if (opening) early = (early + text).slice(-4096);
      return;
    }
    return api.shellWrite(sid, enc.encode(text)).catch((e) => (status.textContent = String(e)));
  };
  const flushEarly = () => {
    const t = early;
    early = "";
    if (t) void send(t);
  };
  const refit = () => {
    if (!host.clientWidth) return; // versteckter Tab
    fit.fit();
    if (sid) api.shellResize(sid, term.cols, term.rows).catch(() => {});
  };
  const ro = new ResizeObserver(refit);
  ro.observe(host);
  term.onData((d) => {
    send(d);
    if (ctx.isActive()) broadcast?.forward(d);
  });

  // Einstellungen wirken sofort auf offene Shells.
  const applySettings = () => {
    const t = termSettings();
    const theme = local ? profileTheme(local, t.theme) : t.theme; // lokal: Design je Profil (Standard: Systemvorbild)
    term.options.theme = resolveTheme(theme);
    term.options.fontSize = t.fontSize;
    term.options.fontFamily = local?.font || t.fontFamily || (themeFont(theme) ? `${themeFont(theme)}, ${FONT}` : FONT);
    // Ganze Fläche (Rand, Statuszeile, Bildlaufleiste) in der Farbe des Schemas, kein Schwarz.
    const bg = term.options.theme?.background ?? "";
    host.style.background = ctx.pane.style.background = bg;
    ctx.pane.style.setProperty("--term-fg", term.options.theme?.foreground ?? "");
    refit();
  };
  applySettings();
  // Gebündelte Monospace-Schrift lädt erst bei Bedarf: danach Zeichengrösse neu messen. Gleiche fontFamily setzen misst
  // nicht neu (xterm reagiert nur auf Änderungen); mit der Breite der Ersatzschrift waren Zeilen zu viele und die
  // untersten verschwanden hinter dem Rand, bis man die Fenstergrösse änderte.
  const remeasure = () => {
    const f = term.options.fontFamily ?? FONT;
    term.options.fontFamily = "monospace";
    term.options.fontFamily = f;
    refit();
  };
  void document.fonts.load("13px 'JetBrains Mono Variable'").then(() => (applySettings(), remeasure()));
  document.fonts.addEventListener("loadingdone", remeasure);
  addEventListener("sesam:terminal-settings", applySettings);
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", applySettings);

  // Ordner/Dateien aus Explorer/Finder aufs Terminal ziehen: Pfad einfügen (wie Windows Terminal).
  const quote = (p: string) => (/[\s'"&()]/.test(p) ? (local?.command.toLowerCase().includes("cmd") ? `"${p}"` : `'${p.replace(/'/g, "'\\''")}'`) : p);
  // Fern-Shell: Dateien kommen in den aktuellen Ordner der Shell (OSC 7) bzw. nach Rückfrage, dann der Pfad in die Zeile.
  let cwd = "";
  term.parser.registerOscHandler(7, (data) => {
    try {
      const u = new URL(data);
      if (u.protocol === "file:") {
        cwd = decodeURIComponent(u.pathname);
        dispatchEvent(new CustomEvent("sesam:shell-cwd", { detail: { conn: c.id, path: cwd } }));
      }
    } catch {}
    return true;
  });
  const unlistenDrop = getCurrentWebview().onDragDropEvent(async (ev) => {
    if (ev.payload.type !== "drop" || !ctx.isActive() || !sid) return;
    await dropPaths(ev.payload.paths);
  });
  // iPad: aus «Dateien» auf die Shell ziehen
  dropFiles(ctx.pane, () => ctx.isActive() && !!sid && !local, (paths) => dropPaths(paths));
  async function dropPaths(paths: string[]) {
    if (!sid) return;
    if (local) {
      send(paths.map(quote).join(" "));
      return term.focus();
    }
    const s = sid;
    const dir = cwd || (await askText("Wohin hochladen?", `Den aktuellen Ordner der Shell kennt Sesam nicht (die Shell meldet ihn nicht). Ordner auf ${c.name}; leer = Home.`, "Hochladen", ""));
    if (dir === null || s !== sid) return;
    status.textContent = `Lade ${paths.length} Element(e) hoch …`;
    try {
      const done = await api.shellUpload(s, paths, dir);
      if (s !== sid) return;
      status.textContent = `Hochgeladen nach ${dir || "Home"}`;
      send(done.map(quote).join(" "));
    } catch (e) {
      if (s !== sid) return;
      status.textContent = `Nicht hochgeladen: ${e}`;
    }
    term.focus();
  }

  // ---------- Türöffner: lokale Dienste des Servers über SSH im Browser ----------
  const hint = navigator.userAgent.includes("Mac") ? "⌘-Klick" : "Strg+Klick";
  if (!local)
    term.registerLinkProvider({
      provideLinks(y, done) {
        // shortcut: Spalten = Zeichen, bei breiten Zeichen davor stimmt der Bereich nicht ganz; umgebrochene Zeilen nicht erkannt.
        const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        const links = [...line.matchAll(LOCAL_RE)].map((m) => ({
          range: { start: { x: m.index! + 1, y }, end: { x: m.index! + m[0].length, y } },
          text: m[0],
          decorations: { underline: true, pointerCursor: true },
          activate: (ev: MouseEvent, text: string) => void ((ev.metaKey || ev.ctrlKey) && door(text)),
          hover: () => (status.textContent = `${hint} öffnet ${m[0]} von ${c.name} über SSH im Browser`),
          leave: () => (status.textContent = ""),
        }));
        done(links.length ? links : undefined);
      },
    });
  let lastDoor = 0;
  async function door(text: string) {
    const a = localAddress(text);
    if (!a || !sid || Date.now() - lastDoor < 600) return; // beide Link-Erkenner melden denselben Klick
    lastDoor = Date.now();
    try {
      const port = await api.shellDoorOpen(sid, a.port, a.v6);
      const url = `${a.https ? "https" : "http"}://127.0.0.1:${port}${a.path}`;
      status.textContent = `Tür offen: ${text} auf ${c.name} → ${url}`;
      await openUrl(url);
      void refreshDoors();
    } catch (e) {
      status.textContent = `Tür nicht geöffnet: ${e}`;
    }
  }
  const doorsBtn: HTMLButtonElement = toolButton(ICON.globe, "Offene Türen", () => void doorsMenu(), { secondary: true });
  doorsBtn.hidden = true;
  async function refreshDoors() {
    const list = sid ? await api.shellDoorList(sid).catch(() => []) : [];
    doorsBtn.hidden = !list.length;
    doorsBtn.title = `Offene Türen (${list.length}): Dienste von ${c.name} über SSH`;
    return list;
  }
  async function doorsMenu() {
    const list = await refreshDoors();
    const v = await openMenu(doorsBtn, [
      ...list.flatMap(([port, v6, l], i) => [
        { value: `o:${l}`, label: `${v6 ? "[::1]" : "localhost"}:${port} → 127.0.0.1:${l}`, icon: ICON.globe, section: i ? undefined : `Türen zu ${c.name}`, separator: i > 0 },
        { value: `c:${port}`, label: "Schliessen", icon: ICON.close },
      ]),
      ...(list.length > 1 ? [{ value: "c:0", label: "Alle schliessen", separator: true }] : []),
    ]);
    if (v?.startsWith("o:")) void openUrl(`http://127.0.0.1:${v.slice(2)}/`);
    else if (v?.startsWith("c:") && sid) {
      await api.shellDoorClose(sid, Number(v.slice(2)));
      void refreshDoors();
    }
    term.focus();
  }

  // ---------- Werkzeugleiste ----------
  const copy = () => {
    const sel = term.getSelection();
    if (sel) api.clipWrite(sel);
    term.focus();
  };
  const paste = async () => {
    const t = await api.clipRead().catch(() => "");
    if (t) term.paste(t);
    term.focus();
  };
  const font = (d: number) => {
    const t = termSettings();
    saveTermSettings({ ...t, fontSize: Math.max(8, Math.min(32, t.fontSize + d)) });
  };
  // Suchleiste über dem Terminal (bleibt offen): Enter sucht nach oben, Umschalt+Enter nach unten, Esc schliesst.
  const findBar = Object.assign(document.createElement("div"), { className: "term-find", hidden: true });
  const findInput = Object.assign(document.createElement("input"), { type: "search", placeholder: "Im Verlauf suchen", spellcheck: false });
  findInput.setAttribute("aria-label", "Im Verlauf suchen");
  const findCount = Object.assign(document.createElement("span"), { className: "note" });
  const findOpts = { caseSensitive: false, decorations: { matchOverviewRuler: "#888", activeMatchColorOverviewRuler: "#f80", activeMatchBorder: "#f80" } };
  const findGo = (up: boolean) => findInput.value && (up ? search.findPrevious(findInput.value, findOpts) : search.findNext(findInput.value, findOpts));
  search.onDidChangeResults(({ resultIndex, resultCount }) => (findCount.textContent = !findInput.value ? "" : resultCount ? `${resultIndex + 1} von ${resultCount}` : "Nicht gefunden"));
  const closeFind = () => {
    findBar.hidden = true;
    search.clearDecorations();
    findCount.textContent = "";
    term.focus();
  };
  findInput.oninput = () => (findInput.value ? findGo(true) : (search.clearDecorations(), (findCount.textContent = "")));
  findInput.onkeydown = (e) => {
    if (e.key === "Enter") (e.preventDefault(), findGo(!e.shiftKey));
    else if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), closeFind());
  };
  findBar.append(
    findInput,
    findCount,
    toolButton(ICON.up, "Weiter oben", () => findGo(true), { compact: true }),
    toolButton(ICON.down, "Weiter unten", () => findGo(false), { compact: true }),
    toolButton(ICON.close, "Suche schliessen", closeFind, { compact: true }),
  );
  host.before(findBar);
  const find = () => {
    findBar.hidden = false;
    findInput.focus();
    findInput.select();
  };
  const broadcastBtn = toolButton(ICON.span, "An alle Shells senden", () => {
    broadcast?.toggle();
    term.focus();
  }, { secondary: true });
  const broadcastBanner = Object.assign(document.createElement("div"), { className: "broadcast-banner", hidden: true });
  broadcastBanner.setAttribute("role", "alert");
  host.before(broadcastBanner);
  broadcastBtn.hidden = !!local;
  broadcastBtn.disabled = true;
  const showTargets = (names: string[], available: boolean) => {
    const on = names.length > 0;
    broadcastBtn.disabled = !available;
    broadcastBtn.classList.toggle("on", on);
    broadcastBtn.setAttribute("aria-pressed", String(on));
    ctx.pane.classList.toggle("broadcasting", on);
    broadcastBanner.hidden = !on;
    broadcastBanner.textContent = on ? `Achtung: Was du tippst, geht auch an ${names.length} weitere SSH-Shell(s) (lokale Terminals nicht).` : "";
    if (on) broadcastBanner.append(" ", Object.assign(document.createElement("span"), { translate: false, textContent: names.join(", ") }));
  };
  // Textbausteine je Verbindung (lokal gespeichert, keine Passwörter hinein).
  const snipKey = `sesam.snippets.${c.id.startsWith("local:") ? "local" : c.id}`;
  const snippets = async () => {
    let list: string[] = [];
    try {
      list = JSON.parse(localStorage.getItem(snipKey) ?? "[]");
    } catch {}
    const v = await openMenu(snipBtn, [
      ...list.map((t, i) => ({ value: String(i), label: t.length > 60 ? `${t.slice(0, 57)}…` : t })),
      { value: "new", label: "Neuer Textbaustein …", separator: list.length > 0 },
      ...(list.length ? [{ value: "clear", label: "Alle Textbausteine löschen" }] : []),
    ]);
    if (v === "new") {
      const t = await askText("Neuer Textbaustein", "Text oder Befehl, der mit einem Klick in die Shell geht. «\\n» am Ende führt ihn aus. Keine Passwörter speichern.", "Sichern");
      if (t) localStorage.setItem(snipKey, JSON.stringify([...list, t]));
    } else if (v === "clear") localStorage.removeItem(snipKey);
    else if (v !== null) send(list[Number(v)].replace(/\\n$/, "\r"));
    term.focus();
  };

  // «Darstellung»: Galerie als Aufklappfeld; Darüberfahren zeigt das Schema sofort in dieser Shell.
  let pop: HTMLElement | null = null;
  const closePop = () => {
    if (!pop) return;
    pop.remove();
    pop = null;
    applySettings(); // Vorschau zurücknehmen
    removeEventListener("pointerdown", outside, true);
    term.focus();
  };
  const outside = (e: Event) => {
    if (pop && !pop.contains(e.target as Node) && !schemeBtn.contains(e.target as Node)) closePop();
  };
  const schemeBtn: HTMLButtonElement = toolButton(ICON.font, "Darstellung", () => {
    if (pop) return closePop();
    pop = document.createElement("div");
    pop.className = "scheme-pop";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Darstellung der Shell");
    const head = document.createElement("div");
    head.className = "scheme-pop-head";
    const title = document.createElement("h3");
    title.textContent = "Farbschema";
    const smaller = Object.assign(document.createElement("button"), { type: "button", textContent: "A−", title: "Schrift kleiner (Strg+-)" });
    const bigger = Object.assign(document.createElement("button"), { type: "button", textContent: "A+", title: "Schrift grösser (Strg++)" });
    smaller.onclick = () => font(-1);
    bigger.onclick = () => font(1);
    head.append(title, smaller, bigger);
    const gallery = schemeGallery(
      local ? profileTheme(local, termSettings().theme) : termSettings().theme,
      (id) => {
        // Lokal: Design dieses Profils; SSH: Design aus den Einstellungen.
        if (local) setProfileTheme(local.id, id);
        else saveTermSettings({ ...termSettings(), theme: id });
        closePop();
      },
      (id) => {
        if (!id) return applySettings();
        term.options.theme = resolveTheme(id);
        host.style.background = ctx.pane.style.background = term.options.theme.background ?? "";
      },
    );
    pop.append(head, gallery);
    // Mit Klammern: ein on…-Handler, der `false` liefert, bricht die Taste ab (die Suche bekam darum keine Buchstaben).
    pop.onkeydown = (e) => {
      if (e.key === "Escape") (e.stopPropagation(), closePop());
    };
    document.body.append(pop);
    // Steht «Darstellung» im Menü «…», hängt das Fenster an «…».
    const r = (schemeBtn.offsetParent ? schemeBtn : (ctx.toolbar.querySelector('[data-tool="Weitere Aktionen"]') ?? schemeBtn)).getBoundingClientRect();
    pop.style.top = `${r.bottom + 6}px`;
    pop.style.right = `${Math.max(8, innerWidth - r.right)}px`;
    addEventListener("pointerdown", outside, true);
    gallery.querySelector<HTMLElement>("[aria-checked=true]")?.focus();
  }, { secondary: true });
  // Bildschirmtastatur: xterm-Eingabefeld plus Zusatztasten (Esc, Strg, Pfeile, F-Tasten).
  const snipBtn = toolButton(ICON.typeClipboard, "Textbausteine", () => void snippets(), { secondary: true });
  const kb = createKeyboard({ pane: ctx.pane, input: term.textarea!, press: (k, m) => term.input(termSequence(k, m, term.modes.applicationCursorKeysMode)) });
  ctx.toolbar.append(
    toolButton(ICON.plus, "Neue Shell", () => ctx.openTab("shell", true), { shortcut: "Strg+Umschalt+T", secondary: true }),
    toolSep(),
    toolButton(ICON.copy, "Kopieren", copy, { shortcut: "Strg+Umschalt+C" }),
    toolButton(ICON.typeClipboard, "Einfügen", paste, { shortcut: "Strg+Umschalt+V", secondary: true }),
    toolButton(ICON.search, "Suchen", find, { shortcut: "Strg+Umschalt+F" }),
    broadcastBtn,
    snipBtn,
    ...(local ? [] : [doorsBtn]),
    ...(local ? [] : [toolButton(ICON.shell, "Gehaltene Sitzungen", () => void heldSessions(), { secondary: true, shortcut: "tmux auf dem Server" })]),
    toolButton(ICON.eye, "Gedächtnis für diese Verbindung ein/aus", () => {
      toggleExclude(c);
      status.textContent = remembers(c) ? "Ausgaben dieser Verbindung kommen ins Gedächtnis." : termSettings().memory ? "Ausgaben dieser Verbindung werden nicht gemerkt." : "Das Gedächtnis ist in den Einstellungen ausgeschaltet.";
    }, { secondary: true }),
    schemeBtn,
    ...(isTouch() ? [kb.button] : []),
    toolSep(),
    local ? toolButton(ICON.close, "Schliessen", () => ctx.closeSelf(), { text: true }) : toolButton(ICON.disconnect, "Trennen", () => ctx.closeSelf(), { text: true }),
  );
  // Rechtsklick: Sesams eigenes Menü statt des Menüs der Webansicht («Schreibrichtung», «Weitere Tools») und statt des
  // Menüs von Programmen, die die Maus übernehmen (z. B. tmux mit «Split», «Kill»).
  const stopRight = (e: MouseEvent) => e.button === 2 && e.stopPropagation();
  host.addEventListener("mousedown", stopRight, true);
  host.addEventListener("mouseup", stopRight, true);
  host.addEventListener("contextmenu", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const sel = term.hasSelection();
    // Einstellung «Rechtsklick kopiert die Markierung» (wie PuTTY): sofort kopieren statt Menü.
    if (sel && termSettings().rightClickCopy) return void (copy(), term.clearSelection());
    const v = await openMenu(host, [
      { value: "copy", label: "Kopieren", icon: ICON.copy, shortcut: keyLabel("Strg+Umschalt+C"), disabled: !sel },
      { value: "paste", label: "Einfügen", icon: ICON.typeClipboard, shortcut: keyLabel("Strg+Umschalt+V") },
      { value: "all", label: "Alles auswählen" },
      { value: "find", label: "Suchen …", icon: ICON.search, shortcut: keyLabel("Strg+Umschalt+F"), separator: true },
      { value: "clear", label: "Verlauf leeren" },
      { value: "explain", label: "Erklären …", icon: ICON.question, disabled: !sel, separator: true },
    ]);
    if (v === "explain") {
      const cmd = await explain(term.getSelection(), local ? navigator.platform : c.os ?? "");
      if (cmd) send(cmd); // ohne Enter: erst prüfen, dann selbst abschicken
    }
    if (v === "copy") copy();
    else if (v === "paste") void paste();
    else if (v === "all") term.selectAll();
    else if (v === "find") void find();
    else if (v === "clear") term.clear();
    term.focus();
  });
  // Tastenkürzel wie in Terminal-Apps (Strg+C ohne Umschalt bleibt beim Server).
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.ctrlKey) return true;
    const k = e.key.toLowerCase();
    if (e.shiftKey && k === "c") return copy(), false;
    if (e.shiftKey && k === "v") return void paste(), false;
    if (e.shiftKey && k === "f") return void find(), false;
    if (e.shiftKey && k === "t") return ctx.openTab("shell", true), false;
    if (!e.shiftKey && (k === "+" || k === "=")) return font(1), false;
    if (!e.shiftKey && k === "-") return font(-1), false;
    return true;
  });

  // ---------- Rechner: Raspberry Pi, Temperatur, Unterspannung ----------
  // Einmal nach dem Verbinden, dann jede Minute, solange der Tab sichtbar ist (vcgencmd nur auf Raspberry Pi OS).
  const baseSub = local ? "" : `SSH · ${c.user}@${c.address}:${c.sshPort}`;
  let hostTimer = 0;
  const watchHost = async () => {
    clearTimeout(hostTimer);
    const s = sid;
    if (!s) return;
    if (ctx.isActive()) {
      const p = await api.shellProbe(s).catch(() => null);
      if (!p || s !== sid) return;
      const pi = p.model.startsWith("Raspberry Pi");
      if (pi || p.osId === "ubuntu") void api.connSetOs(c.id, pi ? "raspberry" : "ubuntu").then((changed) => changed && dispatchEvent(new CustomEvent("sesam:library-changed"))).catch(() => {});
      const parts = [baseSub, pi ? p.model.replace(/ Rev [\d.]+$/, "") : "", p.temp != null ? `${Math.round(p.temp)} °C` : "", p.undervoltNow ? "⚠ Unterspannung" : p.undervoltSinceBoot ? "Unterspannung seit dem Start" : ""];
      ctx.setSub(parts.filter(Boolean).join(" · "));
      if (!pi && p.temp == null) return; // nichts zu beobachten
    }
    hostTimer = window.setTimeout(watchHost, 60_000);
  };

  // ---------- Gehaltene Shell (tmux) ----------
  /** Nach dem ersten Abbruch einer laufenden Shell einmal anbieten, sie künftig auf dem Server zu halten. */
  const offerHold = async () => {
    const key = `sesam.holdAsked.${c.id}`;
    if (local || c.persistShell === "tmux" || c.id.startsWith("quick-") || localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
    if (!(await ask("Shell auf dem Server halten?", `Die Verbindung zu ${c.name} ist abgebrochen. Mit tmux auf dem Server läuft die Shell dort weiter, und Sesam hängt sie beim Neuverbinden wieder an; laufende Befehle gehen nicht verloren. Sesam installiert dafür nichts; fehlt tmux, läuft die Shell wie bisher.`, "Künftig halten", "Nein danke"))) return;
    await api.connSetPersist(c.id, true).catch(() => {});
    c.persistShell = "tmux";
    dispatchEvent(new CustomEvent("sesam:library-changed"));
  };
  /** Gehaltene Sesam-Sitzungen auf diesem Server auflisten und einzelne beenden. */
  const heldSessions = async () => {
    if (!sid) return tell("Nicht verbunden", "Die Liste kommt vom Server; bitte zuerst verbinden.");
    const list = await api.shellHeldList(sid).catch((e) => (tell("Nicht gelesen", String(e)), null));
    if (!list) return;
    if (!list.length) return tell("Gehaltene Sitzungen", "Auf diesem Server läuft keine von Sesam gehaltene Sitzung (oder tmux fehlt).");
    for (const [name, attached, created] of list) {
      const when = created ? new Date(created * 1000).toLocaleString(locale) : "?";
      if (await ask(name, `Gestartet ${when}${attached ? ", gerade angehängt" : ", nicht angehängt (verwaist)"}. Beenden schliesst die Sitzung samt laufenden Befehlen.`, "Beenden", "Weiter")) {
        await api.shellHeldKill(sid, name).catch((e) => tell("Nicht beendet", String(e)));
      }
    }
  };

  // ---------- Verbinden ----------
  const closeSession = (handoff = false) => {
    generation++;
    opening = false;
    early = "";
    clearTimeout(commandTimer);
    clearTimeout(hostTimer);
    broadcast?.close();
    broadcast = undefined;
    if (sid && !handoff) void api.shellClose(sid).catch(() => {});
    sid = null;
    doorsBtn.hidden = true;
  };
  const connect = async () => {
    const attempt = ++generation;
    opening = true;
    refit();
    if (ctx.isActive()) term.focus(); // schon während «Verbinde …» tippen können
    const onEvent = (e: Parameters<Parameters<typeof api.shellOpen>[4]>[0]) => {
      if (attempt !== generation) return;
      if (e.kind === "data") {
        const bytes = new Uint8Array(e.data);
        term.write(bytes);
        rec.feed(bytes);
      }
      else {
        closeSession();
        status.textContent = e.reason;
        ctx.setState("closed");
        if (ctx.isActive()) void offerHold();
      }
    };
    let trust: string | null = null;
    for (;;) {
      try {
        const at = ctx.extra?.attach;
        let opened: string;
        if (at) {
          // Laufende Shell aus einem anderen Fenster: bisherigen Text zeigen, dann weiter.
          if (typeof at.state === "string") term.write(at.state);
          await api.shellAttach(at.sid, onEvent);
          opened = at.sid;
          handoffDone(at.token);
        } else if (local) opened = await api.termOpen(local, term.cols || 80, term.rows || 24, onEvent);
        else opened = await api.shellOpen(c.id, term.cols || 80, term.rows || 24, trust, onEvent, ctx.slot());
        // Der Tab oder die Gegenseite kann vor der Antwort schon geschlossen sein.
        if (attempt !== generation) return void api.shellClose(opened).catch(() => {});
        sid = opened;
        opening = false;
        if (at) api.shellResize(sid, term.cols, term.rows).catch(() => {});
        if (!local) broadcast = joinBroadcast(c.name, send, showTargets);
        status.textContent = "";
        flushEarly();
        // Vorgegebener Befehl (z. B. Setup-Script): getippt, der Benutzer sieht und bestätigt alles im Terminal.
        const command = ctx.extra?.command;
        if (command && !at) commandTimer = window.setTimeout(() => {
          if (attempt === generation) send(command);
        }, 400);
        ctx.setState("connected");
        if (ctx.isActive()) term.focus();
        if (!local) void (watchHost(), refreshDoors());
      } catch (e) {
        if (attempt !== generation) return;
        const msg = String(e);
        if (trust === null && msg.startsWith(HOSTKEY_UNKNOWN)) {
          trust = await askHostKey(c.address, msg);
          if (attempt !== generation) return;
          if (trust) continue;
          status.textContent = "Verbindung abgebrochen: Server nicht bestätigt.";
        } else status.textContent = localNetworkText(msg, c.address) ?? `Keine Verbindung: ${msg}`;
        closeSession();
        ctx.setState("closed");
      }
      break;
    }
  };
  void connect();

  let handedOff = false;
  /** Sichtbarer Inhalt samt Verlauf (letzte 2000 Zeilen) für die Übergabe, mit Farben und Attributen. */
  const bufferText = () => serialize.serialize({ scrollback: 2000 });
  return {
    reconnect() {
      term.write("\r\n\x1b[2m— Neu verbinden —\x1b[0m\r\n");
      void connect();
    },
    autoReconnect: !local,
    handoff: () => (sid ? { sid, state: bufferText() } : null),
    release() {
      handedOff = true;
      this.close();
    },
    close() {
      rec.flush();
      closeSession(handedOff);
      ro.disconnect();
      kb.dispose();
      closePop();
      removeEventListener("sesam:terminal-settings", applySettings);
      unlistenDrop.then((u) => u());
      scheme.removeEventListener("change", applySettings);
      document.fonts.removeEventListener("loadingdone", remeasure);
      term.dispose();
    },
    onHide: () => kb.hide(),
    onShow() {
      requestAnimationFrame(() => {
        refit();
        term.focus();
      });
    },
  };
}

/** Text aus einer OSC-52-Nachricht («c;BASE64», Ziel beliebig); null bei Abfrage («?») oder kaputten Daten. Max. 1 MB. */
export function osc52Text(data: string): string | null {
  const b64 = data.slice(data.indexOf(";") + 1);
  if (!b64 || b64 === "?" || b64.length > 1_400_000) return null;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

if (import.meta.env?.DEV) {
  console.assert(osc52Text("c;R3LDvGV6aQ==") === "Grüezi" && osc52Text("c;?") === null && osc52Text("c;%%") === null, "osc52Text");
}

/** Adressen, die auf dem Server selbst gemeint sind: localhost, 127.0.0.1, 0.0.0.0, [::1], [::] mit Port, optional mit http(s):// und Pfad. */
export const LOCAL_RE = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{1,5}(?:\/[^\s"'<>)\]]*)?/g;

export function localAddress(text: string): { port: number; v6: boolean; https: boolean; path: string } | null {
  const m = /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{1,5})(\/.*)?$/.exec(text.trim());
  const port = m ? Number(m[3]) : 0;
  if (!m || port < 1 || port > 65535) return null;
  return { port, v6: m[2].startsWith("["), https: m[1] === "https://", path: m[4] ?? "/" };
}

/** Touch: Wischen scrollt mit Schwung wie eine iOS-Liste. Als Mausrad an xterm, das daraus je nach Lage den Verlauf,
 *  Pfeiltasten (less, vim) oder Mausrad für das Programm macht. Kurzes Tippen bleibt Tippen (Tastatur, Markieren). */
function touchScroll(host: HTMLElement) {
  let y = 0, t = 0, v = 0, moved = false, raf = 0;
  const wheel = (dy: number) => host.querySelector(".xterm-screen")?.dispatchEvent(new WheelEvent("wheel", { deltaY: dy, deltaMode: 0, bubbles: true, cancelable: true }));
  host.addEventListener("touchstart", (e) => {
    cancelAnimationFrame(raf);
    if (e.touches.length !== 1) return;
    [y, t, v, moved] = [e.touches[0].clientY, e.timeStamp, 0, false];
  }, { passive: true });
  host.addEventListener("touchmove", (e) => {
    if (e.touches.length !== 1) return;
    const ny = e.touches[0].clientY;
    const dy = y - ny;
    if (!moved && Math.abs(dy) < 8) return;
    moved = true;
    e.preventDefault();
    v = 0.7 * (dy / Math.max(1, e.timeStamp - t)) + 0.3 * v; // px je ms
    [y, t] = [ny, e.timeStamp];
    wheel(dy);
  }, { passive: false });
  host.addEventListener("touchend", () => {
    if (!moved || Math.abs(v) < 0.1) return;
    let last = performance.now();
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      v *= Math.pow(0.95, dt / 16); // Schwung klingt wie bei iOS in gut einer Sekunde aus
      if (Math.abs(v) < 0.02) return;
      wheel(v * dt);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  });
}
