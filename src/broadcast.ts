/** Nur bereits verbundene SSH-Shells desselben Fensters. Beim Einschalten
 *  die Empfänger festhalten. Ein Neuverbinden ergibt eine neue Sitzung. */
export function sshBroadcast() {
  type Peer = { name: string; send: (data: string) => void; refresh: () => void };
  const connected = new Set<Peer>();
  const refreshAll = () => connected.forEach((peer) => peer.refresh());
  return (name: string, send: Peer["send"], render: (names: string[], available: boolean) => void) => {
    let targets: Peer[] = [];
    const self: Peer = {
      name, send,
      refresh() {
        targets = targets.filter((peer) => connected.has(peer));
        render(targets.map((peer) => peer.name), connected.has(self) && connected.size > 1);
      },
    };
    connected.add(self);
    refreshAll();
    return {
      toggle() {
        if (!connected.has(self)) return;
        targets = targets.length ? [] : [...connected].filter((peer) => peer !== self);
        self.refresh();
      },
      forward(data: string) {
        for (const peer of targets) peer.send(data);
      },
      close() {
        if (!connected.delete(self)) return;
        targets = [];
        self.refresh();
        refreshAll();
      },
    };
  };
}
