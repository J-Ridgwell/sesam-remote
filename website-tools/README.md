# Website: Screenshots neu erzeugen

Die Bilder in `website/img/*-light|dark-*.webp` und `ipad-*.webp` sind die echte Oberfläche (index.html, src/),
im Browser gerendert. Das Tauri-Backend ist durch `mock.js` ersetzt (Beispiel-Bibliothek, Shell-Ausgabe aus
`shell.js`, Remote-Bild aus `desk.js`). Windows-Darstellung mit Fluent-Symbolen; die Fensterknöpfe sind
ausgeblendet. Auf macOS zeichnet das System die SF Symbols, das geht im Browser nicht.

```bash
npx vite --port 1420 &                       # im Repo-Wurzelordner
cd website-tools
ACT=./act-sel.mjs node shot.mjs lib-light light win 1440 900 ./desk.js,./shell.js
# weitere: act-desk, act-shell, act-files, act-cred; Schema light|dark; ipad statt win (1180 820, Desktop mit act-ipad-desk)
node phone.mjs iphone-lib-light light        # iPhone (402 × 874)
node og.mjs                                  # website/img/og.png
```

Danach PNG → WebP (1440 und 2400 px breit, Qualität 82), siehe Dateinamen in `website/img/`.

## Mobile Sitzungen in WebKit prüfen

Im Wurzelordner mit Playwright und installiertem WebKit ausführen (getestet mit Playwright 1.66.1).
Der Test lädt nur Dateien aus `dist` und nutzt die Beispieldaten aus diesem Ordner.
Er prüft Drehung, Vollbild, Tab-Leiste, Tastatur, Abbruch und parallele Rückfragen.
Er prüft auch die Suche in Hilfe und Befehlspalette auf Englisch und Deutsch,
frühe RDP- und VNC-Bilder vor der Sitzungs-ID und die Messung der Verbindungsqualität.
Die native Statusleiste wird über den Tauri-Aufruf geprüft. Ihre Darstellung muss auf dem Gerät kontrolliert werden.

```bash
npm run build
node website-tools/session-check.mjs
```

Mit `OUT` auf einen vorhandenen Ordner werden zusätzlich zwei Ansichten im Querformat gespeichert.
