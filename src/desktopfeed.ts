import { Channel } from "@tauri-apps/api/core";

// Tauri stellt Nachrichten in Reihenfolge zu. Fehlt nach dem App-Wechsel ein Abruf,
// warten auch alle späteren Bilder und sogar das Kanalende auf diese Nummer.
function release(channel: Channel<ArrayBuffer>) {
  channel.onmessage = () => {};
  // In Tauri 2 hat Channel keine öffentliche Methode zum vorzeitigen Abmelden.
  const runtime = (window as Window & { __TAURI_INTERNALS__?: { unregisterCallback?: (id: number) => void } }).__TAURI_INTERNALS__;
  runtime?.unregisterCallback?.(channel.id);
}

/** Nur den Bildkanal ersetzen. Die Sitzung mit ihren Eingaben läuft weiter. */
export function desktopFeed(draw: (message: ArrayBuffer) => void) {
  let current: Channel<ArrayBuffer> | null = null;
  let switching: { previous: Channel<ArrayBuffer>; done: Promise<void> } | undefined;
  const start = () => {
    const channel = new Channel<ArrayBuffer>((message) => {
      if (current === channel) draw(message);
    });
    current = channel;
    return channel;
  };
  const close = () => {
    if (current) release(current);
    if (switching) release(switching.previous);
    current = null;
    switching = undefined;
  };
  return {
    open() {
      close();
      return start();
    },
    refresh(attach: (channel: Channel<ArrayBuffer>) => Promise<void>) {
      // WebKit und das native Fenster können dieselbe Rückkehr zeitversetzt melden.
      // Bis die Übernahme bestätigt ist, gibt es genau einen Rückfallkanal.
      if (switching) return switching.done;
      const previous = current;
      if (!previous) return Promise.resolve();
      const next = start();
      const done = Promise.resolve().then(async () => {
        if (current !== next) return;
        try {
          await attach(next);
          if (current === next) release(previous);
        } catch (e) {
          if (current === next) {
            current = previous;
            release(next);
          }
          throw e;
        } finally {
          if (switching?.previous === previous) switching = undefined;
        }
      });
      switching = { previous, done };
      return done;
    },
    close,
  };
}
