import test from "node:test";
import assert from "node:assert/strict";
import { mockIPC } from "@tauri-apps/api/mocks";
import { watchSystemBars } from "../src/systembars.ts";

test("iPhone quer blendet die Uhr nur in der Sitzung aus und lässt die Randgesten frei", (t) => {
  let changed;
  let fullscreen = false;
  let landscape = true;
  const session = { hidden: true, classList: { contains: (name) => name === "fullscreen" && fullscreen } };
  globalThis.window = Object.assign(new EventTarget(), { crypto: globalThis.crypto });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.MutationObserver = class {
    constructor(callback) { changed = callback; }
    observe(el, opts) {
      assert.equal(el, session);
      assert.deepEqual(opts.attributeFilter, ["hidden", "class"]);
    }
  };
  t.after(() => {
    delete globalThis.MutationObserver;
    delete globalThis.document;
    delete globalThis.window;
  });
  const calls = [];
  mockIPC((cmd, args) => calls.push([cmd, args.on, args.hideStatusBar]));
  watchSystemBars(session, () => landscape);
  const check = (on, hidden) => assert.deepEqual(calls.splice(0), [["immersive", on, hidden]]);
  check(false, false);
  session.hidden = false;
  changed();
  window.dispatchEvent(new Event("resize"));
  check(false, true);
  fullscreen = true;
  changed();
  check(true, true);
  fullscreen = false;
  changed();
  check(false, true);
  landscape = false;
  window.dispatchEvent(new Event("resize"));
  check(false, false);
  landscape = true;
  document.dispatchEvent(new Event("visibilitychange"));
  check(false, true);
  session.hidden = true;
  changed();
  check(false, false);
});
