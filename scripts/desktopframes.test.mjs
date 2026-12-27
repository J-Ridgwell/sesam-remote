import test from "node:test";
import assert from "node:assert/strict";
import { desktopFrames } from "../src/desktopframes.ts";

test("Beide Bilder vor der Sitzungs-ID werden nach dem Öffnen genau einmal bestätigt", () => {
  const acks = [];
  let now = 50;
  const stats = desktopFrames(id => acks.push(id), () => now);
  assert.equal(stats.firstMs, null);
  now = 350;
  stats.drawn(null, 12);
  now = 400;
  stats.drawn(null, 16);
  assert.deepEqual(acks, []);
  stats.connected("v1");
  stats.connected("v1");
  assert.deepEqual(acks, ["v1", "v1"]);
  stats.drawn("v1", 4);
  assert.deepEqual(acks, ["v1", "v1", "v1"]);
  assert.equal(stats.firstMs, 300);
});

test("Bildrate und Datenmenge folgen der vergangenen Zeit auch bei verzögertem Timer", () => {
  let now = 0;
  const stats = desktopFrames(() => {}, () => now);
  stats.drawn("r1", 0);
  assert.equal(stats.firstMs, null);
  assert.equal(stats.sample(), null);
  now = 150;
  for (let i = 0; i < 100; i++) stats.drawn("r1", 50000);
  now = 4000;
  assert.deepEqual(stats.sample(), { fps: 25, mb: 1.25 });
  stats.drawn("r1", 2000000);
  now = 6000;
  assert.deepEqual(stats.sample(), { fps: 0.5, mb: 1 });
  now = 8000;
  assert.deepEqual(stats.sample(), { fps: 0, mb: 0 });
  assert.equal(stats.firstMs, 150);
});

test("Ein neuer Verbindungsversuch übernimmt keine ausstehenden Bestätigungen", () => {
  const acks = [];
  const ack = id => acks.push(id);
  desktopFrames(ack).drawn(null, 4);
  const retry = desktopFrames(ack);
  retry.connected("r2");
  assert.equal(retry.firstMs, null);
  assert.deepEqual(acks, []);
});
