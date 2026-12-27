import test from "node:test";
import assert from "node:assert/strict";
import { remoteFile, trackTransfers } from "../src/files/transfers.ts";

test("Bearbeiten über Suche oder Vergleich behält den Unterordner", () => {
  assert.deepEqual(remoteFile("/home/sub/config.txt"), { remoteDir: "/home/sub", name: "config.txt" });
  assert.deepEqual(remoteFile("/home/config.txt"), { remoteDir: "/home", name: "config.txt" });
  assert.deepEqual(remoteFile("/config.txt"), { remoteDir: "/", name: "config.txt" });
});

function launch(tracker, log) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let send;
  const transfer = tracker.start(
    (progress) => { send = progress; return promise; },
    (p) => log.push(p.state),
    () => log.push("cancel"),
  );
  return { transfer, send, resolve, reject };
}

test("Abbruch während des Verbindens stoppt auch die verspätete ID", async () => {
  const log = [];
  const tracker = trackTransfers(async (id) => log.push(id));
  const { transfer, resolve, send } = launch(tracker, log);
  assert.equal(tracker.size, 1);
  transfer.cancel();
  send({ state: "running" });
  resolve("t1");
  await Promise.resolve();
  send({ state: "done" });
  transfer.cancel();
  assert.deepEqual(log, ["cancel", "t1"]);
  assert.equal(tracker.size, 0);
});

test("Tab schliessen beendet laufende und noch startende Übertragungen", async () => {
  const log = [];
  const tracker = trackTransfers(async (id) => log.push(id));
  const a = launch(tracker, log);
  const b = launch(tracker, log);
  a.resolve("a");
  await Promise.resolve();
  assert.equal(a.transfer.id, "a");
  assert.equal(tracker.size, 2);
  tracker.cancelAll();
  b.resolve("b");
  await Promise.resolve();
  a.send({ state: "failed" });
  b.send({ state: "done" });
  assert.deepEqual(log, ["a", "cancel", "cancel", "b"]);
  assert.equal(tracker.size, 0);
});

test("Ende vor ID und gescheiterter Start lassen keine laufende Übertragung zurück", async () => {
  const log = [];
  const tracker = trackTransfers(async (id) => log.push(id));
  const a = launch(tracker, log);
  a.send({ state: "running" });
  a.send({ state: "done" });
  a.resolve("t1");
  launch(tracker, log).reject("offline");
  await Promise.resolve();
  assert.equal(tracker.size, 0);
  tracker.cancelAll();
  assert.deepEqual(log, ["running", "done", "failed"]);
});
