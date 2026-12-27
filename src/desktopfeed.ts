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
  const start = () => {
    const channel = new Channel<ArrayBuffer>((message) => {
      if (current === channel) draw(message);
    });
    current = channel;
    return channel;
  };
  return {
    open() {
      if (current) release(current);
      return start();
    },
    async refresh(attach: (channel: Channel<ArrayBuffer>) => Promise<void>) {
      const previous = current;
      if (!previous) return;
      const next = start();
      try {
        await attach(next);
      } catch (e) {
        if (current === next) current = previous;
        else release(previous);
        release(next);
        throw e;
      }
      release(previous);
    },
    close() {
      if (current) release(current);
      current = null;
    },
  };
}
