// Mobile Sitzung im gebauten WebKit-Frontend. Kein Server und keine echten Verbindungen.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { webkit } = createRequire(import.meta.url)("playwright");
const mocks = ["mock.js", "desk.js", "shell.js"].map(f => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
const errors = [];
const browser = await webkit.launch();

async function fixture(device, width, height, protocol = "rdp", locale = "en-US") {
  const page = await browser.newPage({
    viewport: { width, height }, locale, isMobile: true, hasTouch: true, deviceScaleFactor: 2, offline: true,
    userAgent: `Mozilla/5.0 (${device}; CPU OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148`,
  });
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const { hostname, pathname } = new URL(route.request().url());
    if (hostname !== "sesam.test" || !/^\/(?:assets\/[\w.-]+|sesam-icon\.svg)?$/.test(pathname)) return route.abort();
    return route.fulfill({ path: "dist" + (pathname === "/" ? "/index.html" : pathname) });
  });
  await page.addInitScript({ content: mocks + `
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__deskW = 1600; window.__deskH = 900;
    window.__conns = [window.__conns[${protocol === "vnc" ? 0 : 3}]];
    window.__conns[0].fitToWindow = false;
    window.__mockHandlers.update_status = () => ({ install: "never" });
    const events = new Map();
    window.__mockHandlers["plugin:event|listen"] = ({ event, handler }) => { events.set(event, handler); return handler; };
    window.notify = (event, payload) => window.__TAURI_INTERNALS__.runCallback(events.get(event), { event, payload });
    window.__mockHandlers.immersive = args => { window.bars = args; };
  ` });
  await page.goto("http://sesam.test/");
  await page.locator(device === "iPad" ? "#conn-rows tr[data-id]" : ".door-desktop").first().waitFor();
  return page;
}

const click = (page, selector) => page.locator(selector).first().evaluate(el => el.click());
const disconnect = page => click(page, "#tabs .tab[aria-selected=true] .tab-close:not(.tab-min)");
const visible = (page, selector, on) => page.locator(selector).waitFor({ state: on ? "visible" : "hidden" });
async function bars(page, on, hideStatusBar) {
  await page.waitForFunction(([full, hidden]) => window.bars?.on === full && window.bars.hideStatusBar === hidden, [on, hideStatusBar]);
}

async function layout(width, height) {
  const page = await fixture("iPhone", width, height);
  await page.addStyleTag({ content: ":root{--sa-b:21px!important}@media(orientation:landscape){:root{--sa-l:62px!important;--sa-r:62px!important}}" });
  await visible(page, "#phone-tabs", true);
  await click(page, ".door-desktop");
  await page.waitForFunction(() => document.querySelector(".desktop canvas")?.width === 1600);
  await bars(page, false, true);
  await visible(page, "#phone-tabs", false);
  await visible(page, "#session-back", true);
  const padding = () => page.locator("#session").evaluate(el => parseFloat(getComputedStyle(el).paddingBottom));
  assert.equal(await padding(), 21);
  const pane = page.locator("#session-panes");
  const bounds = await pane.boundingBox();
  const heightGain = await page.evaluate(() => {
    const pane = document.querySelector("#session-panes");
    const height = pane.clientHeight;
    const session = document.querySelector("#session");
    session.style.paddingBottom = getComputedStyle(document.body).getPropertyValue("--tabbar-space");
    const extra = height - pane.clientHeight;
    session.style.removeProperty("padding-bottom");
    return extra;
  });
  assert.ok(heightGain >= 59);
  console.log(`${width}×${height} — Sitzung ${Math.round(bounds.height)} CSS-Pixel hoch (+${heightGain})`);
  if (process.env.OUT) await page.screenshot({ path: `${process.env.OUT}/session-${width}.png`, scale: "css" });

  // WebKit benötigt für touch die Bildschirmkoordinaten nach der Skalierung in titlebar.ts.
  const keys = page.locator("#session-toolbar .menu-button:visible").filter({ hasText: "Keys" });
  const point = await keys.evaluate(el => {
    const r = el.getBoundingClientRect(), s = visualViewport.scale;
    return [(r.x + r.width / 2) * s, (r.y + r.height / 2) * s];
  });
  await page.touchscreen.tap(...point);
  await visible(page, "[role=menu]", true);
  await page.keyboard.press("Escape");
  await page.locator(".desktop canvas").first().focus();
  for (const key of ["Control+k", "Control+n", "Control+,"]) await page.keyboard.press(key);
  assert.equal(await page.locator("dialog[open]").count(), 0);
  assert.ok(await page.evaluate(() => window.__calls.includes("rdp_key")));
  await click(page, '#session-toolbar [data-tool="Vollbild"]');
  await bars(page, true, true);
  assert.equal(await padding(), 0);
  await page.setViewportSize({ width: height, height: width });
  await visible(page, "#phone-tabs", false);
  await click(page, ".fs-bar [title='Exit Full Screen'],.fs-bar [title='Vollbild beenden']");
  await bars(page, false, false);
  await visible(page, "#phone-tabs", true);
  assert.ok(await padding() >= 80);
  await page.setViewportSize({ width, height });
  await bars(page, false, true);
  await visible(page, "#phone-tabs", false);
  await click(page, '#session-toolbar [data-tool="Tastatur"]');
  await visible(page, ".osk-bar", true);
  assert.equal(await page.locator(".osk-bar").evaluate(el => getComputedStyle(el).bottom), "0px");
  await click(page, ".osk-bar .close");
  await visible(page, ".osk-bar", false);
  await visible(page, "#phone-tabs", false);

  // Beim Wechsel in die Bibliothek darf ein begonnener langer Druck keinen Klick senden.
  await page.locator(".desktop canvas").first().evaluate(canvas => {
    canvas.setPointerCapture = () => {};
    canvas.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", pointerId: 3, clientX: 260, clientY: 120, bubbles: true }));
    document.querySelector("#session-back").click();
  });
  await bars(page, false, false);
  await visible(page, "#phone-tabs", true);
  await page.keyboard.press("F11");
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => window.__calls.includes("rdp_pointer")), false);
  assert.equal(await page.locator("#session.fullscreen").count(), 0);
  await click(page, "#phone-tabs [data-tab=settings]");
  await visible(page, "#settings #phone-tabs", true);
  await click(page, "#phone-tabs [data-tab=session]");
  await bars(page, false, true);
  await visible(page, "#phone-tabs", false);
  await disconnect(page);
  await visible(page, "#phone-tabs", true);
  await bars(page, false, false);
  assert.equal(await page.locator("#phone-tabs [data-tab=session]").isDisabled(), true);
  await page.close();
}

async function tablet() {
  const page = await fixture("iPad", 1024, 768);
  await page.locator("#conn-rows tr[data-id]").first().dispatchEvent("dblclick");
  await visible(page, "#session-back", true);
  await bars(page, false, false);
  await page.setViewportSize({ width: 740, height: 500 });
  await visible(page, "body.phone", true);
  await visible(page, "#phone-tabs", false);
  await bars(page, false, false);
  await click(page, "#session-back");
  await visible(page, "#phone-tabs", true);
  await click(page, "#phone-tabs [data-tab=settings]");
  await visible(page, "#settings #phone-tabs", true);
  await page.setViewportSize({ width: 1024, height: 768 });
  await visible(page, "body:not(.phone)", true);
  assert.equal(await page.locator("#settings #phone-tabs").count(), 0);
  await page.setViewportSize({ width: 500, height: 740 });
  await visible(page, "#settings #phone-tabs", true);
  await click(page, "#phone-tabs [data-tab=session]");
  await visible(page, "#session-back", true);
  await visible(page, "#phone-tabs", true);
  await page.close();
}

async function retry() {
  const page = await fixture("iPhone", 844, 390, "vnc");
  await page.evaluate(() => {
    window.__mockHandlers.vnc_open = args => { window.channel = args.onEvent; return "v1"; };
  });
  await click(page, ".door-desktop");
  await visible(page, '#tabs [data-state="connected"]', true);
  await page.evaluate(() => window.__send(window.channel, Uint8Array.of(3).buffer, 0));
  await visible(page, ".reconnect-bar", true);
  await disconnect(page);
  await page.waitForTimeout(2200);
  assert.deepEqual(await page.evaluate(() => window.__calls.filter(c => c === "vnc_open" || c === "vnc_close")), ["vnc_open", "vnc_close"]);
  await page.close();
}

async function prompts() {
  const page = await fixture("iPhone", 390, 844);
  await page.evaluate(() => {
    window.answers = [];
    window.__mockHandlers.ssh_prompt_answer = args => window.answers.push(args);
    for (const id of [1, 2, 3]) {
      window.notify("ssh-prompt", { id, host: "mock" + id, user: "test", name: "SSH", instructions: "", prompts: id === 2 ? [] : [["Test", id === 3]] });
    }
    window.notify("ssh-prompt-done", 2); // Der wartende Hinweis ist bereits erledigt.
  });
  await visible(page, "#ask-input", true);
  assert.match(await page.locator("#ask-title").innerText(), /mock1/);
  assert.equal(await page.locator("#ask-input").getAttribute("type"), "password");
  await page.fill("#ask-input", " first ");
  await click(page, "#ask-ok");
  await page.waitForFunction(() => document.querySelector("#ask-title").textContent.includes("mock3"));
  assert.equal(await page.inputValue("#ask-input"), "");
  assert.equal(await page.locator("#ask-input").getAttribute("type"), "text");
  assert.deepEqual(await page.evaluate(() => window.answers), [{ id: 1, answers: [" first "] }]);
  await click(page, "#ask-cancel");
  await page.waitForFunction(() => window.answers.length === 2);
  assert.deepEqual(await page.evaluate(() => window.answers[1]), { id: 3, answers: null });
  await page.close();
}

async function lateOpen(kind, command) {
  const page = await fixture("iPhone", 844, 390);
  await page.evaluate(command => {
    window.closedIds = [];
    window.__mockHandlers[command + "_open"] = () => new Promise(resolve => window.finishOpen = () => resolve(command === "sftp" ? { sid: "late", scp: false } : "late"));
    window.__mockHandlers[command + "_close"] = ({ sid }) => window.closedIds.push(sid);
  }, command);
  await click(page, ".door-" + kind);
  await page.waitForFunction(() => !!window.finishOpen);
  await visible(page, "#phone-tabs", false);
  await disconnect(page);
  await visible(page, "#phone-tabs", true);
  await page.evaluate(() => window.finishOpen());
  await page.waitForFunction(() => window.closedIds.length > 0);
  assert.deepEqual(await page.evaluate(() => window.closedIds), ["late"]);
  assert.equal(await page.evaluate(() => window.__calls.includes("shell_write")), false);
  await page.close();
}

async function language(locale) {
  const page = await fixture("iPhone", 440, 956, "rdp", locale);
  const en = locale === "en-US";
  await page.keyboard.press("Control+Shift+p");
  await page.fill(".palette input", en ? "open desktop" : "desktop öffnen");
  const name = await page.evaluate(() => window.__conns[0].name);
  assert.ok((await page.locator("#palette-list").textContent()).includes(name + (en ? ": Open Desktop" : ": Desktop öffnen")));
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.notify("help", "rdp-gnome"));
  await visible(page, "#help[open] #help-body h1", true);
  assert.equal(await page.locator("#help-nav .nav-item").count(), 10);
  assert.equal(await page.locator(".help-search").getAttribute("aria-label"), en ? "Search Help" : "Hilfe durchsuchen");
  assert.equal(await page.locator("#help-body pre .copy").first().textContent(), en ? "Copy" : "Kopieren");
  await page.fill(".help-search", "a-no-match-123");
  assert.equal(await page.locator("#help-body").textContent(), en ? "No matching guides found." : "Keine passende Anleitung gefunden.");
  await page.fill(".help-search", en ? "keyring" : "Schlüsselbund");
  assert.match(await page.locator("#help-body h1").textContent(), en ? /^RDP with GNOME/ : /^RDP mit GNOME/);
  await page.close();
}

async function firstFrames(protocol) {
  const page = await fixture("iPhone", 956, 440, protocol);
  await page.evaluate(p => {
    window.acks = [];
    window.__mockHandlers.desktop_ack = ({ sid }) => window.acks.push(sid);
    window.__mockHandlers[p + "_open"] = ({ onEvent }) => {
      window.__send(onEvent, Uint8Array.of(1, 0, 2, 0, 1).buffer, 0);
      for (let i = 1; i <= 2; i++) {
        window.__send(onEvent, Uint8Array.of(7, 0, 1, 0, i - 1, 0, 0, 0, 1, 0, 1, i * 10, 20, 30, 255).buffer, i);
      }
      return new Promise(resolve => window.finish = () => resolve("first"));
    };
  }, protocol);
  await click(page, ".door-desktop");
  await page.waitForFunction(() => !!window.finish);
  assert.deepEqual(await page.evaluate(() => window.acks), []);
  await page.evaluate(() => window.finish());
  await page.waitForFunction(() => window.acks.length >= 2);
  assert.deepEqual(await page.evaluate(() => window.acks), ["first", "first"]);
  assert.deepEqual(await page.locator(".desktop canvas").first().evaluate(c => [...c.getContext("2d").getImageData(0, 0, 2, 1).data]), [10, 20, 30, 255, 20, 20, 30, 255]);
  if (await page.locator(".quality-btn").isVisible()) {
    await page.locator(".quality-btn").click();
  } else {
    await page.getByRole("button", { name: "More Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Connection Quality", exact: true }).click();
  }
  await visible(page, ".quality-pop", true);
  const stats = await page.locator(".quality-pop").textContent();
  assert.ok(stats.includes("Connection (" + protocol.toUpperCase() + ")"));
  assert.match(stats, /Time to First Frame\d+ msUpdates per Second/);
  await page.close();
}

try {
  await language("en-US");
  await language("de-DE");
  await firstFrames("rdp");
  await firstFrames("vnc");
  await layout(956, 440);
  await layout(844, 390);
  await tablet();
  await retry();
  await prompts();
  await lateOpen("desktop", "rdp");
  await lateOpen("shell", "shell");
  await lateOpen("files", "sftp");
  assert.deepEqual(errors, []);
  console.log("WebKit OK");
} finally {
  await browser.close();
}
