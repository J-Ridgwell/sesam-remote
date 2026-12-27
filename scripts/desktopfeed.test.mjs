import test from "node:test";
import assert from "node:assert/strict";
import { mockIPC } from "@tauri-apps/api/mocks";
import { desktopFeed } from "../src/desktopfeed.ts";

function fixture(t) {
  globalThis.window = { crypto: globalThis.crypto };
  t.after(() => { delete globalThis.window; });
  mockIPC(() => {});
  const { callbacks } = window.__TAURI_INTERNALS__;
  const pixels = [];
  const feed = desktopFeed((message) => pixels.push(new Uint8Array(message)[0]));
  const send = (channel, index, value) => callbacks.get(channel.id)?.({ index, message: Uint8Array.of(value).buffer });
  return { feed, pixels, callbacks, send };
}

test("Nach dem App-Wechsel blockiert ein verlorenes Bild den neuen Kanal nicht", async (t) => {
  const { feed, pixels, callbacks, send } = fixture(t);
  const old = feed.open();
  send(old, 0, 10);
  send(old, 2, 12); // Abruf 1 fehlt. Tauri wartet auch mit dem Kanalende darauf.
  callbacks.get(old.id)({ index: 3, end: true });
  assert.deepEqual(pixels, [10]);
  await feed.refresh(async (next) => {
    send(next, 0, 20); // Vollbild noch vor der Antwort auf desktop_attach
    send(old, 1, 11); // verspätet, darf das neue Bild nicht überschreiben
    send(next, 1, 21);
  });
  assert.deepEqual(pixels, [10, 20, 21]);
  assert.equal(callbacks.size, 1);
  feed.close();
  assert.equal(callbacks.size, 0);
});

test("Wiederholtes Fortsetzen gibt blockierte Kanäle frei, auch ohne Kanalende", async (t) => {
  const { feed, pixels, callbacks, send } = fixture(t);
  send(feed.open(), 1, 1);
  for (let i = 0; i < 5; i++) {
    await feed.refresh(async (next) => send(next, 0, 20 + i));
    assert.equal(callbacks.size, 1);
  }
  assert.deepEqual(pixels, [20, 21, 22, 23, 24]);
});

test("Fehlgeschlagener Kanalwechsel erhält die Sitzung und öffnet geschlossene Tabs nicht erneut", async (t) => {
  const { feed, pixels, callbacks, send } = fixture(t);
  const old = feed.open();
  await assert.rejects(feed.refresh(async () => { throw new Error("offline"); }), /offline/);
  send(old, 0, 10);
  assert.deepEqual(pixels, [10]);
  await feed.refresh(async (next) => {
    feed.close();
    send(next, 0, 20);
  });
  await feed.refresh(assert.fail);
  assert.deepEqual(pixels, [10]);
  assert.equal(callbacks.size, 0);
});

test("Gleichzeitige Meldungen beim Fortsetzen teilen einen Wechsel und denselben Rückfallkanal", async (t) => {
  const { feed, pixels, callbacks, send } = fixture(t);
  const old = feed.open();
  const pending = Promise.withResolvers();
  const first = feed.refresh(() => pending.promise);
  await Promise.resolve();
  const second = feed.refresh(assert.fail);
  assert.equal(callbacks.size, 2);
  pending.reject(new Error("offline"));
  await Promise.all([assert.rejects(first, /offline/), assert.rejects(second, /offline/)]);
  assert.equal(callbacks.size, 1);
  send(old, 0, 10);
  await feed.refresh(async (next) => send(next, 0, 20));
  assert.deepEqual(pixels, [10, 20]);
  assert.equal(callbacks.size, 1);
});

test("Verspätete Antwort beim Neuverbinden lässt den neuen Bildkanal unberührt", async (t) => {
  const { feed, pixels, callbacks, send } = fixture(t);
  feed.open();
  const pending = Promise.withResolvers();
  const first = feed.refresh(() => pending.promise);
  await Promise.resolve();
  feed.close();
  assert.equal(callbacks.size, 0);
  feed.open();
  const attached = Promise.withResolvers();
  const second = feed.refresh(async (next) => {
    await attached.promise;
    send(next, 0, 20);
  });
  pending.reject(new Error("geschlossen"));
  await assert.rejects(first, /geschlossen/);
  const duplicate = feed.refresh(assert.fail);
  attached.resolve();
  await Promise.all([second, duplicate]);
  assert.deepEqual(pixels, [20]);
  assert.equal(callbacks.size, 1);
});
