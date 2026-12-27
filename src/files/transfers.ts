import type { Progress } from "../api";

/** Suche und Vergleich liefern relative Pfade. Der Upload verwendet den
 *  Dateinamen der lokalen Kopie und braucht daher den tatsächlichen Elternordner. */
export function remoteFile(path: string) {
  const i = path.lastIndexOf("/");
  return { remoteDir: i < 0 ? "." : path.slice(0, i) || "/", name: path.slice(i + 1) };
}

/** Die ID kommt über den Aufruf zurück, der Fortschritt über einen eigenen Kanal.
 *  Ein Abbruch oder das Ende kann schon vor der ID eintreffen. */
export function trackTransfers(cancel: (id: string) => Promise<void>) {
  const active = new Set<() => void>();
  const abort = (id: string) => void cancel(id).catch(() => {});
  return {
    get size() { return active.size; },
    cancelAll() {
      for (const stop of active) stop();
    },
    start(
      launch: (progress: (p: Progress) => void) => Promise<string>,
      report: (p: Progress) => void,
      onCancel: () => void,
    ) {
      let tid: string | undefined;
      let cancelled = false;
      const stop = () => {
        if (!active.delete(stop)) return;
        cancelled = true;
        if (tid) abort(tid);
        onCancel();
      };
      active.add(stop);
      const progress = (p: Progress) => {
        if (!active.has(stop)) return;
        if (p.state !== "running") active.delete(stop);
        report(p);
      };
      launch(progress).then(
        (id) => {
          tid = id;
          if (cancelled) abort(id);
        },
        (error) => progress({ state: "failed", error: String(error) }),
      );
      return { get id() { return tid; }, cancel: stop };
    },
  };
}
