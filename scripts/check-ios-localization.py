"""iOS-Sprachen prüfen. Ohne Argument die Quellen, mit Pfad die gebaute IPA."""

import argparse
import plistlib
import re
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1] / "src-tauri"
APP = ROOT / "gen/apple/sesam-remote_iOS"
LANGUAGES = {"de", "en"}
TABLES = ("InfoPlist", "Localizable", "AppShortcuts")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def strings(path):
    # Diese Dateien verwenden je eine kurze, unmaskierte Zeile pro Eintrag.
    result = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("//"):
            continue
        match = re.fullmatch(r'\s*"([^"]+)"\s*=\s*"([^"]+)";\s*', line)
        require(match and match[1] not in result, f"{path}: {line}")
        result[match[1]] = match[2]
    require(result, f"{path} ist leer")
    return result


def check_info(info, prompts):
    require(info["CFBundleDevelopmentRegion"] == "en", "iOS muss auf Englisch zurückfallen")
    require(set(info["CFBundleLocalizations"]) == LANGUAGES, "Sprachen fehlen")
    for key, value in prompts.items():
        require(info[key] == value, f"{key} hat einen anderen Standardtext")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ipa", nargs="?", type=Path)
    args = parser.parse_args()
    tables = {}
    for table in TABLES:
        for language in LANGUAGES:
            name = f"{language}.lproj/{table}.strings"
            tables[name] = strings(APP / name)
        en, de = (tables[f"{lang}.lproj/{table}.strings"] for lang in ("en", "de"))
        require(en.keys() == de.keys(), f"{table}: Schlüssel stimmen nicht überein")
        for key in en:
            slots = [sorted(re.findall(r"\$\{\w+\}", text)) for text in (key, en[key], de[key])]
            require(slots[0] == slots[1] == slots[2], f"{table}: Platzhalter in {key}")

    prompts = tables["en.lproj/InfoPlist.strings"]
    for service in ("FaceID", "LocalNetwork", "Microphone"):
        require(f"NS{service}UsageDescription" in prompts, f"{service}: Abfragetext fehlt")
    # Diese skalaren Schlüssel kommen zuerst aus Xcode, dann aus der gemeinsamen
    # Datei und schliesslich aus Info.ios.plist. Die IPA prüft die echte Zusammenführung.
    info = {}
    for path in (APP / "Info.plist", ROOT / "Info.plist", ROOT / "Info.ios.plist"):
        info.update(plistlib.loads(path.read_bytes()))
    check_info(info, prompts)
    if args.ipa:
        with ZipFile(args.ipa) as ipa:
            path, = [p for p in ipa.namelist() if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", p)]
            check_info(plistlib.loads(ipa.read(path)), prompts)
            for name, expected in tables.items():
                raw = ipa.read(path.removesuffix("Info.plist") + name)
                require(plistlib.loads(raw) == expected, f"{name} wurde nicht richtig verpackt")
    print("IPA OK" if args.ipa else "Quellen OK")


if __name__ == "__main__":
    main()
