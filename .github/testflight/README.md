# Private TestFlight builds of Sesam Test

Push a reviewed commit to `testflight` in the owner's fork to build and publish.
To bring in changes from another branch, merge or cherry-pick them into
`testflight` and review the resulting diff before pushing. Keep the release
workflow and its scripts on this branch. Changes on other branches and pull
requests do not publish. An ordinary push to this branch is a release, including
a documentation-only change.

The GitHub-hosted Mac compiles an unsigned arm64 app with bundle ID
`io.github.jridgwell.sesamtest`. A fresh Ubuntu runner verifies the artifact,
signs it, uploads it and waits for Apple to validate it and assign it to the
single automatic internal group. The marketing version comes from Sesam.
The build number is 100 plus the workflow run number, so rerunning an
accepted upload reuses its number. Keep the workflow filename stable.
When multiple releases are queued, only the latest pending push is retained.

The workflow and logs are public. Only the unsigned IPA is stored as a
GitHub artifact, for one day. The signing job runs the release scripts from
the exact pushed commit, without running application code or installing
project dependencies. Both tools have pinned SHA-256 digests. Never print
credentials, upload a key as an artifact, enable shell tracing or add a
pull request trigger to this release job.

## Rust dependency cache

The Mac job caches Cargo downloads and compiled dependencies under
`src-tauri/target` for the iPhone build. Sesam itself is rebuilt on every
push, including frontend-only changes. The cache key tracks the Rust
toolchain, runner platform, release settings, Cargo manifests and lockfile,
and the Xcode build. Cargo can reuse matching crates after a lockfile change.
The first build after an eviction or toolchain change may take the full time.

Check the run summary for an exact cache hit. To force a clean build, delete
the matching entry in Actions → Caches. The signing job never restores or
saves this cache.

## Access and maintenance

- Keep the owner-only branch rule and branch-only deployment policy in
  place. Adding a collaborator stops the release check. Review every change
  to the workflow or release scripts, including changes from upstream.
- Keep Apple credentials in the branch-restricted `sesam-testflight`
  environment. Do not put them in repository secrets. Anyone who can
  change a permitted release workflow can potentially use the secrets.
- To renew signing, update `TF_P12_B64`, `TF_P12_PASSWORD` and
  `TF_PROFILE_B64` together with the matching Apple Distribution identity
  and App Store Connect profile. Use single-line Base64 for binary inputs.
- For key rotation, update `TF_API_KEY_B64`, `TF_KEY_ID` and
  `TF_ISSUER_ID` together. Keep the Developer role. The upload check
  expects `TF_TEAM_ID`, `TF_APP_ID`, `TF_GROUP_ID` and `TF_TESTER_ID`
  for this app and one internal tester. No external testers are invited.
- To pause uploads, disable the workflow in GitHub Actions. Check App
  Store Connect for an already received upload before starting another run.
  If Apple rejected a binary, fix it and push a new commit for a fresh
  build number. If only delivery failed, retry the failed job while its
  artifact is available.
