"""Sign a flat, unsigned Sesam iPhone app on an isolated Linux runner."""
import base64
import datetime
import hashlib
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import struct
import subprocess
import tempfile
import zipfile

BUNDLE = "io.github.jridgwell.sesamtest"
NAME = "Sesam Test"
ROOT = f"Payload/{NAME}.app"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unpack(archive, work, number):
    app = work / ROOT
    app.mkdir(parents=True)
    seen = set()
    with zipfile.ZipFile(archive) as ipa:
        require(sum(f.file_size for f in ipa.infolist()) < 500_000_000, "IPA too large")
        for entry in ipa.infolist():
            if entry.filename in ("Payload/", ROOT + "/"):
                continue
            path = Path(entry.filename)
            require(path.is_relative_to(ROOT) and ".." not in path.parts
                    and path not in seen and not stat.S_ISLNK(entry.external_attr >> 16),
                    "Invalid IPA member")
            seen.add(path)
            relative = path.relative_to(ROOT)
            require(not any(p.endswith((".appex", ".app", ".dylib", ".framework"))
                            or p in ("_CodeSignature", "embedded.mobileprovision")
                            for p in relative.parts), "Nested code or existing signature")
            if entry.is_dir():
                continue
            dest = app / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            with ipa.open(entry) as src, dest.open("xb") as output:
                shutil.copyfileobj(src, output)
            dest.chmod(0o755 if relative == Path(NAME) else 0o644)
    info = app / "Info.plist"
    data = plistlib.loads(info.read_bytes())
    require(data["CFBundleIdentifier"] == BUNDLE
            and data["CFBundleDisplayName"] == data["CFBundleExecutable"] == NAME
            and data["CFBundlePackageType"] == "APPL"
            and 1 in data["UIDeviceFamily"] and "iPhoneOS" in data["CFBundleSupportedPlatforms"]
            and not data.get("CFBundleURLTypes"), "Unexpected app identity or platform")
    with (app / NAME).open("rb") as stream:
        require(struct.unpack("<II", stream.read(8)) == (0xfeedfacf, 0x0100000C), "Expected arm64")
    version = data["CFBundleShortVersionString"]
    require(re.fullmatch(r"[0-9]+(\.[0-9]+){1,2}", version), "Unexpected version")
    require(100 < number <= 9999, "Invalid build number")
    data["CFBundleVersion"] = str(number)
    info.write_bytes(plistlib.dumps(data, fmt=plistlib.FMT_BINARY))
    return app, version


def run(*args):
    return subprocess.check_output(args)


def sign(archive, target, number):
    # Remove the secret values from the environment before starting any child processes.
    secrets = {name: os.environ.pop(name) for name in
               ("P12_B64", "P12_PASSWORD", "PROFILE_B64", "TEAM_ID")}
    team = secrets["TEAM_ID"]
    require(hashlib.sha256(archive.read_bytes()).hexdigest() == os.environ["IPA_SHA256"],
            "Unexpected build checksum")
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        app, version = unpack(archive, work, number)
        identity = work / "identity.p12"
        password = work / "password"
        key = work / "identity.pem"
        cert = work / "distribution.pem"
        profile = app / "embedded.mobileprovision"
        identity.write_bytes(base64.b64decode(secrets["P12_B64"], validate=True))
        password.write_text(secrets["P12_PASSWORD"].rstrip("\r\n"))
        profile.write_bytes(base64.b64decode(secrets["PROFILE_B64"], validate=True))
        profile.chmod(0o644)
        # OpenSSL supports the modern PBES2 PKCS#12 encoding on Linux.
        args = ("openssl", "pkcs12", "-in", identity, "-passin", f"file:{password}")
        run(*args, "-nocerts", "-noenc", "-out", key)
        run(*args, "-nokeys", "-clcerts", "-out", cert)
        require(run("openssl", "pkey", "-in", key, "-pubout")
                == run("openssl", "x509", "-in", cert, "-pubkey", "-noout"),
                "Certificate/key mismatch")
        run("openssl", "x509", "-in", cert, "-checkend", "0", "-noout")
        # Profile is a trusted environment secret. Inspect its CMS contents locally.
        decoded = plistlib.loads(run("openssl", "cms", "-verify", "-inform", "DER",
                                     "-binary", "-in", profile, "-noverify"))
        e = decoded["Entitlements"]
        app_id = f"{team}.{BUNDLE}"
        require(decoded["ExpirationDate"] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
                and run("openssl", "x509", "-in", cert, "-outform", "DER") in decoded["DeveloperCertificates"]
                and "ProvisionedDevices" not in decoded and not decoded.get("ProvisionsAllDevices")
                and e["application-identifier"] == app_id
                and e["com.apple.developer.team-identifier"] == team
                and e["get-task-allow"] is False and e["beta-reports-active"] is True
                and f"{team}.*" in e["keychain-access-groups"], "Unexpected or expired signing profile")
        entitlements = work / "entitlements.plist"
        entitlements.write_bytes(plistlib.dumps({
            "application-identifier": app_id, "com.apple.developer.team-identifier": team,
            "get-task-allow": False, "beta-reports-active": True,
            "keychain-access-groups": [app_id],
        }))
        # Do not print signer diagnostics containing certificate subject or private paths.
        subprocess.run(["rcodesign", "--config-file", "/dev/null", "sign", "--timestamp-url", "none",
                        "--pem-file", key, "--pem-file", cert, "--team-name", team,
                        "--entitlements-xml-file", entitlements, app],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        run("rcodesign", "verify", app / NAME)
        require((app / "_CodeSignature/CodeResources").is_file(), "Missing resource signature")
        with zipfile.ZipFile(target, "x", compression=zipfile.ZIP_DEFLATED) as result:
            for file in sorted(app.rglob("*")):
                if file.is_file():
                    result.write(file, file.relative_to(work))
        print(f"Signed {NAME} {version} ({number}) for iPhone")


if __name__ == "__main__":
    os.umask(0o077)
    sign(Path("Sesam-Test.ipa"), Path("TestFlight.ipa"), 100 + int(os.environ["GITHUB_RUN_NUMBER"]))
