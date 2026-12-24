"""Upload only to Sesam Test and verify its sole automatic internal audience."""
import base64
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile
import time
import zipfile


def check(ok, message):
    if not ok:
        raise SystemExit(message)


def asc(*args):
    # Only emit fixed status messages. Apple errors can include account details or URLs.
    result = subprocess.run(["asc", *args, "--output", "json"], capture_output=True)
    if result.returncode:
        raise SystemExit(f"Apple request failed ({' '.join(args[:2])}). Check App Store Connect.")
    return json.loads(result.stdout)


def verify_destination(app, group, tester):
    actual = asc("apps", "view", "--id", app, "--fields", "bundleId,name")["data"]
    check(actual["id"] == app and actual["attributes"]["bundleId"] == "io.github.jridgwell.sesamtest"
          and actual["attributes"]["name"] == "Sesam Test", "Unexpected app")
    groups = asc("testflight", "groups", "list", "--app", app, "--paginate")["data"]
    auto = [g for g in groups if g["attributes"].get("hasAccessToAllBuilds")]
    check(len(auto) == 1 and auto[0]["id"] == group
          and auto[0]["attributes"]["isInternalGroup"] is True
          and not auto[0]["attributes"].get("publicLinkEnabled"), "Unexpected automatic group")
    members = asc("testflight", "groups", "testers", "list", "--group-id", group)["data"]
    check([member["id"] for member in members] == [tester], "Unexpected internal testers")
    print("Verified private TestFlight destination and one authorized tester.", flush=True)


def verify_build(build_id, group):
    for _ in range(20):
        result = asc("builds", "info", "--build-id", build_id, "--include", "buildBetaDetail")
        state = result["data"]["attributes"]
        check(not state["expired"] and state["processingState"] not in ("FAILED", "INVALID"),
              "Apple rejected or expired the build")
        if state["processingState"] == "VALID" and any(
            detail["type"] == "buildBetaDetails"
            and detail["attributes"]["internalBuildState"] == "IN_BETA_TESTING"
            for detail in result.get("included", [])
        ):
            visible = asc("builds", "groups", "list", "--build-id", build_id)
            if visible.get("complete") and visible.get("groupCount"):
                check(visible["groupCount"] == 1 and visible["groups"][0]["id"] == group
                      and visible["groups"][0]["type"] == "internal", "Unexpected TestFlight audience")
                return
        time.sleep(15)
    raise SystemExit("The uploaded build has not reached the private group yet.")


def publish():
    app = os.environ["ASC_APP_ID"]
    group = os.environ.pop("TF_GROUP_ID")
    tester = os.environ.pop("TF_TESTER_ID")
    with zipfile.ZipFile("TestFlight.ipa") as ipa:
        info = plistlib.loads(ipa.read("Payload/Sesam Test.app/Info.plist"))
    number = str(100 + int(os.environ["GITHUB_RUN_NUMBER"]))
    version = info["CFBundleShortVersionString"]
    check(info["CFBundleIdentifier"] == "io.github.jridgwell.sesamtest"
          and info["CFBundleVersion"] == number and re.fullmatch(r"[0-9.]+", version),
          "Unexpected upload identity")
    with tempfile.TemporaryDirectory() as temp:
        key = Path(temp) / "upload.p8"
        key.write_bytes(base64.b64decode(os.environ.pop("API_KEY_B64"), validate=True))
        os.environ.update(ASC_PRIVATE_KEY_PATH=str(key), ASC_BYPASS_KEYCHAIN="1",
                          ASC_NO_UPDATE="1", DO_NOT_TRACK="1")
        verify_destination(app, group, tester)
        print(f"Uploading {version} ({number}) and waiting for Apple processing.", flush=True)
        result = asc("builds", "upload", "--app", app, "--ipa", "TestFlight.ipa",
                     "--if-exists", "skip", "--wait", "--poll-interval", "25s")
        build_id = result.get("buildId")
        if not build_id and result.get("alreadyUploaded"):
            build_id = asc("builds", "info", "--app", app, "--platform", "IOS",
                           "--version", version, "--build-number", number)["data"]["id"]
        check(build_id, "Apple did not return a build ID")
        verify_build(build_id, group)
        message = f"Sesam Test {version} ({number}) is available to the private internal group."
        print(message)
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            print(message, file=summary)


if __name__ == "__main__":
    os.umask(0o077)
    publish()
