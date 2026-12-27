/** Je Verbindungsversuch ein neuer Zähler. Gemessen wird nach dem Zeichnen
 *  aller Rechtecke, nicht beim Empfang der Grösse oder des Mauszeigers. */
export function desktopFrames(ack: (id: string) => void, now = () => performance.now()) {
  const started = now();
  let since = started;
  let firstMs: number | null = null;
  let frames = 0, bytes = 0, pending = 0;
  return {
    get firstMs() { return firstMs; },
    drawn(id: string | null, size: number) {
      if (size > 0) {
        if (firstMs === null) firstMs = Math.round(now() - started);
        frames++;
        bytes += size;
      }
      if (id) ack(id);
      else pending++;
    },
    // Der Kanal kann schon vor der Antwort auf rdp_open / vnc_open liefern.
    // Sonst fehlt für jedes frühe Bild ein Platz im Sendefenster des Backends.
    connected(id: string) {
      while (pending > 0) {
        pending--;
        ack(id);
      }
    },
    sample() {
      const end = now();
      const seconds = (end - since) / 1000;
      if (seconds <= 0) return null;
      const rate = { fps: Math.round(frames / seconds * 10) / 10, mb: bytes / seconds / 1e6 };
      frames = bytes = 0;
      since = end;
      return rate;
    },
  };
}
