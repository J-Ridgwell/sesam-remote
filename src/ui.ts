import { HOSTKEY_UNKNOWN } from "./api";

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Ein gemeinsamer Dialog für alle Tabs. Erst wenn das Ergebnis erfasst und
// aufgeräumt ist, darf die nächste Verbindung ihre eigene Frage stellen.
interface Options {
  verbatim?: boolean;
  alt?: string;
  detail?: string;
  check?: string;
  input?: "text" | "password";
  value?: string;
  signal?: AbortSignal;
}
type Answer = { v: "ok" | "alt" | null; all: boolean; value: string };
let dialogs = Promise.resolve();

function question(title: string, text: string, ok: string, cancel: string | null, opts: Options = {}) {
  const result = dialogs.then(async (): Promise<Answer> => {
    if (opts.signal?.aborted) return { v: null, all: false, value: "" };
    const dlg = byId<HTMLDialogElement>("ask");
    byId("ask-title").textContent = title;
    const message = byId("ask-text");
    message.translate = !opts.verbatim;
    message.textContent = text;
    byId("ask-ok").textContent = ok;
    byId("ask-ok").classList.toggle("danger", /löschen|entfernen|ersetzen/i.test(ok));
    byId("ask-cancel").hidden = cancel === null;
    byId("ask-cancel").textContent = cancel ?? "";
    byId("ask-detail").hidden = opts.detail === undefined;
    byId("ask-detail").textContent = opts.detail ?? "";
    byId("ask-alt").hidden = opts.alt === undefined;
    byId("ask-alt").textContent = opts.alt ?? "";
    const box = byId("ask-check");
    const check = box.querySelector("input")!;
    box.hidden = opts.check === undefined;
    check.checked = false;
    box.querySelector("span")!.textContent = opts.check ?? "";
    const input = byId<HTMLInputElement>("ask-input");
    input.hidden = !opts.input;
    input.type = opts.input ?? "text";
    input.value = opts.value ?? "";
    input.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        dlg.close("ok");
      }
    };
    const dismiss = () => dlg.close("cancel");
    try {
      dlg.returnValue = "";
      dlg.showModal();
      opts.signal?.addEventListener("abort", dismiss, { once: true });
      if (opts.input) input.focus();
      await new Promise<void>(done => dlg.addEventListener("close", () => done(), { once: true }));
      const v = dlg.returnValue;
      return { v: v === "ok" || v === "alt" ? v : null, all: check.checked, value: v === "ok" ? input.value : "" };
    } finally {
      if (opts.verbatim) {
        message.textContent = "";
        message.removeAttribute("translate");
      }
      opts.signal?.removeEventListener("abort", dismiss);
      input.value = "";
      input.type = "text";
      input.onkeydown = null;
      input.hidden = true;
    }
  });
  dialogs = result.then(() => {}, () => {});
  return result;
}

export async function choose(title: string, text: string, detail: string, ok: string, alt: string, cancel = "Abbrechen") {
  return (await question(title, text, ok, cancel, { alt, detail })).v;
}

export async function chooseAll(title: string, text: string, detail: string, ok: string, alt: string, cancel: string, check: string) {
  const { v, all } = await question(title, text, ok, cancel, { alt, detail, check });
  return { v, all };
}

export async function ask(title: string, text: string, ok = "OK", cancel: string | null = "Abbrechen", signal?: AbortSignal) {
  return (await question(title, text, ok, cancel, { signal })).v === "ok";
}

export const tell = (title: string, text: string) => ask(title, text, "OK", null).then(() => {});

/** Das angezeigte Passwort niemals übersetzen oder nach dem Schliessen im Dialog lassen. */
export async function showPassword(title: string, password: string) {
  return (await question(title, password, "Kopieren", "Schliessen", { verbatim: true })).v === "ok";
}

export async function askText(title: string, text: string, ok: string, value = "", signal?: AbortSignal) {
  const answer = await question(title, text, ok, "Abbrechen", { input: "text", value, signal });
  return answer.v === "ok" ? answer.value.trim() : null;
}

export async function askPassword(title: string, text: string, ok: string, signal?: AbortSignal) {
  const answer = await question(title, text, ok, "Abbrechen", { input: "password", signal });
  return answer.value || null; // Leerzeichen gehören zum Passwort
}

/** Fingerabdruck eines unbekannten SSH-Servers bestätigen lassen. `msg` beginnt mit HOSTKEY_UNKNOWN. */
export async function askHostKey(address: string, msg: string): Promise<string | null> {
  const [alg, fp, other] = msg.slice(HOSTKEY_UNKNOWN.length).split("|");
  const ok = await ask(
    other ? "Anderer Server-Schlüssel" : "Unbekannter Server",
    other
      ? `Achtung: Für ${address} ist schon ein Schlüssel eines anderen Typs bekannt. Jetzt zeigt der Server diesen ${alg}-Schlüssel. Das ist normal, wenn der Server mehrere Schlüssel hat, kann aber auch ein Angriff im Netz sein. Nur vertrauen, wenn der Fingerabdruck mit dem Server übereinstimmt (ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub).\n\n${alg}\n${fp}`
      : `${address} ist noch nicht bekannt. Vergleiche den Fingerabdruck mit dem Server (ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub), bevor du ihm vertraust.\n\n${alg}\n${fp}`,
    "Vertrauen und verbinden",
  );
  return ok ? fp : null;
}
