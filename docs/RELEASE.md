# Release Process

Arlet releases are built on a Windows release VM and orchestrated by Node.js
scripts (`scripts/`), following the same architecture as postal-snap (Windows
scope only). The pipeline is an explicit state machine: preflight → licenses →
version sync → quality gate → session → draft → builds → signing and upload →
mirror → draft verification → publish → published verification.

The quality gate includes the offline built-frontend smoke in
[`docs/TESTING.md`](TESTING.md). Apple authorization, signed canary installers,
Azure signing, and live updater feeds remain explicit release-environment gates.

## One-time setup (owner)

1. **Updater keypair.** Already generated for this project: the **public**
   key is committed in `src-tauri/tauri.conf.json`
   (`plugins.updater.pubkey`); the **private** key and its password live only
   in the gitignored `.env` on the dev machine (`TAURI_SIGNING_PRIVATE_KEY`,
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`). Back them up offline and copy them
   to the release VM when cutting a release — losing them means shipping a
   new app identity, since installed clients pin the public key. To rotate,
   run `npx tauri signer generate -w <file> --ci`, replace both sides, and
   treat it as a breaking update event. Until the pubkey is set,
   `npm run release:preflight` fails by design.
2. **Azure Artifact Signing.** Once per release VM as Administrator:
   `npm run setup:win:artifact-signing`. Fill the `AZURE_*` variables in
   `.env` (see `.env.example`). Only the exact value `SKIP_WIN_CODESIGN=1`
   permits unsigned beta/local-development builds; the centralized release
   policy rejects it for stable versions, and CI/release VMs never set it.
3. **GPG.** Set `GPG_KEY_ID` or `GPG_RELEASE_FINGERPRINT` in `.env` for
   detached `.asc` signatures.
4. **Release mirror.** Set `AFTER_PACK_LOC` in `.env` to an absolute directory
   **outside** the repository. Stable releases refuse to finalize without it:
   after verification, cleaned artifacts are mirrored there with hash checks,
   because `release:finalize` then resets the checkout to the released commit.
   Betas skip the mirror unless `OVERRIDE_BETA_MIRROR_SKIP=1`. The folder holds
   the latest mirrored release only, since published names carry no version and
   each mirror overwrites them. GitHub keeps the older ones.
5. **MusicKit developer token (hosted).** Release builds embed no token. Each
   launch downloads a signed copy from
   `https://music-api.arlet.rosiecdn.win/musickit/arlet-token.json`, so the
   token is republished separately from releases, with `npm run token:publish`
   on the release machine:
   - With `MUSICKIT_TEAM_ID`, `MUSICKIT_KEY_ID`, and `MUSICKIT_P8_PATH` set
     (the `.p8` outside the repo), it mints a fresh 180-day token with no
     `origin` claim into `.env`. Dev
     `MUSICKIT_TOKEN_ORIGINS`/`MUSICKIT_TOKEN_TTL_SECONDS` are ignored.
   - With none of them set, it reuses the pasted `MUSICKIT_DEVELOPER_TOKEN`, so
     the `.p8` can stay off the release VM. Mint elsewhere with
     `MUSICKIT_TOKEN_ORIGINS` blank and paste the JWT.
   - With only some set, it fails rather than reuse a stale token.
   - It checks the token with Apple, signs `arlet-musickit-developer-token-v1`
     plus the token with `tauri signer sign` (`TAURI_SIGNING_PRIVATE_KEY` and
     its password), verifies the signature against `plugins.updater.pubkey`,
     and confirms the CDN endpoint's origin is the Spaces bucket. It uploads
     the file to DigitalOcean Spaces as public-read, reads it back from the
     origin, flushes that one CDN path, and polls the public URL until it
     serves the new file.
   - `npm run token:publish -- --if-expiring` publishes only when the live file
     is missing or invalid, or has 60 days or fewer left. `prerelease:prepare`
     runs it before `release:preflight`.
   - `npm run token:check` reads the live file without secrets. It must be
     valid, have at least 45 days left, and be accepted by Apple.
   - Installs keep the newest token by `iat`. Republishing an older file does
     not roll back installs that already cached a bad token. Recover by minting
     and publishing a fresh token (newer `iat`) from a known-good key with
     `npm run token:publish`. Reusing a pasted JWT helps only if its `iat` is
     newer than the bad one.

   Setup goes in `.env` (see `.env.example`): `ARLET_TOKEN_SPACES_KEY`,
   `ARLET_TOKEN_SPACES_SECRET`, `ARLET_TOKEN_SPACES_BUCKET`,
   `ARLET_TOKEN_SPACES_REGION`, and `ARLET_TOKEN_CDN_ID` (from
   `doctl compute cdn list`). Use a Spaces key limited to that bucket and a
   doctl token limited to CDN, after `doctl auth init`. The CDN's edge TTL is 7
   days, and each publish flushes it.

   `release:preflight` requires the live file to be healthy (at least 45 days
   left, accepted by Apple) and its signature to verify.

   Before publishing a token from a new Media Services key, wait a day. A new
   key's library requests fail for about two hours (see the 0.1.0 notes
   below), and a hosted token reaches every 0.5.x install at once. Versions
   0.4.x and older keep the token they embedded.

   0.1.0 failed every library (`/v1/me`) request for two reasons, fixed in
   0.1.1:
   - Its token had `origin: ["http://tauri.localhost"]`. Apple accepts such a
     token for catalog requests but refuses library requests, even from that
     origin. Release tokens now carry no `origin` claim.
   - Its Media Services key was created the same morning. A new key passes
     catalog requests right away, but library requests failed for about two
     hours. Create a new key at least a day before releasing with it.

   The `origin` check catches the first. Nothing automated catches the
   second: library requests need a signed-in user. Before publishing, sign in
   to a build that downloads the hosted token and open Library. Republish the
   hosted token before it expires (see Recurring duties).

6. **Signed minimum-version policy.** Release builds fetch
   `https://music-api.arlet.rosiecdn.win/musickit/min-version.json`, beside the
   hosted MusicKit token. It is signed with the Tauri updater key and verified
   against the public key in `src-tauri/tauri.conf.json`. To inspect a
   candidate without publishing it, sign and validate it locally. The example
   writes under the ignored `release/` directory; create that directory first if
   it is absent (`New-Item -ItemType Directory -Force release` in PowerShell):

   ```text
   npm run min-version:sign -- --stable 0.0.0 --beta 0.5.0-beta.2 --output release/min-version.json
   npm run min-version:validate -- release/min-version.json
   ```

   Publishing signs its own candidate with the same `.env` key, so the file
   above is not an input to publication.

   `stable` must be a stable semver; `beta` may be stable or `-beta.N` semver.
   `0.0.0` disables enforcement for that installed-version family. A stable
   installation uses the stable floor and a beta installation uses the beta
   floor, regardless of its selected updater channel. `issuedAt` is the
   signed Unix-seconds revision. Clients accept only a newer verified policy,
   and keep their last verified copy through outages. To lower a floor after
   clients have seen a policy, publish a newly signed policy with a strictly
   greater `issuedAt`; restoring the older file is ignored by those clients.
   This file can affect only installations that already implement signed-policy
   support. An older installation cannot be forced by this file alone. Beta1's
   legacy unsigned mandatory-update behavior is separate and does not consume
   this signed policy.

   **Publish the successor before raising its floor.** From the checkout for
   the successor release, run `npm run release:verify:published`. It verifies
   the public channel manifests and the referenced signed installers. Confirm
   that the release family affected by the floor has a downloadable successor
   at or above that floor, then sign the policy. Do not point a floor at a draft
   or a release that is not yet served by the affected clients' channel.

   **Beta floor and the Stable channel.** A beta installation is held to the
   beta floor even when its update channel is set to Stable
   (`status_for` in `src-tauri/src/min_version.rs` picks the beta floor for any
   prerelease build). Its update check still reads the stable feed: `resolveFeed`
   in `src/updater.ts` sends the `stable` channel to the default stable target,
   while `auto` and `beta` read the beta target. If the beta floor is raised
   above every published stable release, those installations are locked behind
   the update gate. Until the stable feed serves a release at or above the floor,
   only **Download manually** helps. Raise the beta floor only when a release
   that satisfies it is on every feed the affected installations read, including
   the stable feed for installations set to Stable.

   Publish with `min-version:publish`. It signs the candidate with the `.env`
   updater key, verifies that signature, and runs the checks below before any
   upload. It then uploads to the Spaces origin, reads the object back, flushes
   only `musickit/min-version.json` on the CDN, and polls the public URL until it
   serves the same bytes. Run the dry run first; it signs and checks but uploads
   nothing and prints only the non-secret fields:

   ```powershell
   npm run min-version:publish -- --stable 0.0.0 --beta 0.5.0-beta.2 --dry-run
   npm run min-version:publish -- --stable 0.0.0 --beta 0.5.0-beta.2
   npm run min-version:check
   ```

   The publish refuses, before any upload, when:

   - the live file is unreachable, answers other than 200 or 404 (a 403 is an
     error), is not a valid policy, or does not verify;
   - the live file answers 404 and `--first-publish` was not passed;
   - `--issued-at` (default: now) is not newer than the live `issuedAt`;
   - a floor is lower than the live floor, unless `--allow-lower` is passed.
     `0.0.0` counts as lower;
   - a non-zero stable floor is above either `latest-windows-x86_64.json` or
     `latest-windows-aarch64.json` on `releases/latest`, or a non-zero beta floor
     is above any of the four `latest-windows-beta-*.json` manifests, or a
     needed feed manifest cannot be read. `0.0.0` skips that check;
   - the configured CDN endpoint's origin is not the configured Space.

   A beta floor above the stable feed version prints a warning and still
   publishes (see the beta floor note above).

   **First publish.** Add `--first-publish` to the publish command (and its dry
   run). Use it only when no policy was ever published: it accepts a 404, so
   there is no live file to compare floors against. Before the first publish,
   confirm that the beta floor is a released, installable beta: the beta feed
   manifests must already serve that version or higher. Until the first
   successful publish, `min-version:check` fails with "is not published"
   (HTTP 404); that is expected.

   `npm run min-version:check` is read-only and needs no secrets. It requires
   the live file to answer 200, be a valid policy, and verify against the pinned
   updater key. Run it after every publish.

   Publishing needs `doctl` authenticated with the CDN-scoped token (step 5) and
   the Spaces keys and signing key in `.env`. The AWS CLI is no longer used for
   this file.

   Both the publish and `min-version:check` verify the exact policy payload
   against the pinned updater public key. Publication is complete only when
   `min-version:publish` reports that the CDN serves the new file and
   `min-version:check` passes afterward. DigitalOcean documents the
   [Spaces upload flow](https://docs.digitalocean.com/products/spaces/how-to/add-and-remove-files/)
   and [single-file CDN flush](https://docs.digitalocean.com/products/spaces/how-to/manage-cdn-cache/).

   **Rollback:** keep the last live JSON file as a reference. Set the floors
   to a known-good release (or `0.0.0` to disable that family), then publish a
   newer revision with the same checks. Rollback lowers the floors, so it needs
   `--allow-lower`:

   ```powershell
   Invoke-WebRequest "https://music-api.arlet.rosiecdn.win/musickit/min-version.json" -OutFile release/min-version-live.json
   $lastLive = Get-Content release/min-version-live.json -Raw | ConvertFrom-Json
   $rollbackIssuedAt = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
   if ($rollbackIssuedAt -le $lastLive.issuedAt) { $rollbackIssuedAt = $lastLive.issuedAt + 1 }
   $rollbackStable = "0.0.0"
   $rollbackBeta = "0.0.0"
   npm run min-version:publish -- --stable $rollbackStable --beta $rollbackBeta --issued-at $rollbackIssuedAt --allow-lower --dry-run
   npm run min-version:publish -- --stable $rollbackStable --beta $rollbackBeta --issued-at $rollbackIssuedAt --allow-lower
   npm run min-version:check
   ```

   The live timestamp must increase; clients ignore restored older policies.
   A Media Services `.p8` key only mints Apple Music JWTs; it does not sign this
   policy. Rotating that key requires publishing a fresh hosted token. The
   Tauri updater key signs updater artifacts, hosted-token envelopes, and
   minimum-version policies; changing it changes the app's pinned trust root
   and is a separate updater migration, not a MusicKit-key rotation.

7. **GitHub CLI.** `gh auth login` with rights to create/edit releases in
   `BurntToasters/Arlet`, the only repository the release scripts use.
   `release:preflight` requires `gh auth status` to pass.

## License notices

`release:licenses` regenerates the npm and cargo inventories that ship in the
app (Settings → Open-source licenses). The cargo step runs with
`--require-complete`: it covers only crates compiled for the Windows targets
and fails when a crate ships no license file and its SPDX expression has no
canonical text in `scripts/license-texts/`. Add the missing text there.

## Version and branch policy

- `x.y.z-beta.n` releases from `beta`; `x.y.z` releases from `main`.
- `release:preflight` enforces the branch, a clean tree pushed to its
  upstream, synchronized versions (`package.json`, `tauri.conf.json`,
  `Cargo.toml`), updater pubkey presence, NSIS target config, and credential
  hygiene (no `.p8` in the worktree, no tracked private key or `.env*` file
  other than `.env.example`, no Vite-exposed MusicKit developer token), and the
  live hosted MusicKit token (step 5).
- Before any build it also requires the settings the later steps need, and
  lists every missing one at once: `GPG_KEY_ID` or `GPG_RELEASE_FINGERPRINT`
  (16 to 40 hex digits), `TAURI_SIGNING_PRIVATE_KEY`, the `AZURE_*` signing
  values (unless `SKIP_WIN_CODESIGN=1`), `AFTER_PACK_LOC` for a stable (absolute,
  outside the repository), and a working `gh auth status`. It reads them from
  the environment, so run it on its own as
  `npx dotenv -e .env -- npm run release:preflight`.
- It also signs a small file with the release key, and reads GitHub's releases:
  it stops for a version that is already published, duplicate or mistagged
  drafts, a draft at another commit, or a stable not above the latest stable.
- Stable release boundaries reject the recovery overrides `SKIP_WIN_CODESIGN`
  and `FORCE_UPLOAD`, and a non-canonical `UPDATER_LIVE_BASE_URL`. These remain
  available only for intentional beta or local development flows.

## Release notes contract

Author release notes in the root [`CHANGELOG.md`](../CHANGELOG.md) before
running `npm run release:preflight`. The file follows the BCLS standard
(`../BCLS/STANDARD.md`, kind `binary`), the same as Zinnia: downloads table,
`> [!IMPORTANT]` signing callout, support link, `## Changes in` sections, and
the `## ℹ️ Release Info` footer. The package version must have exactly one
heading in this form, with the colon inside the backticks:

```markdown
## Changes in `v1.2.3:`

- **UI:** User-visible change.
```

Stable versions (`vX.Y.Z`) and beta versions (`vX.Y.Z-beta.N`) are supported.

- **GitHub draft body:** the whole `CHANGELOG.md`, set by `npm run
release:draft`. `npm run release:verify:draft` (and `release:publish`) fail
  if the draft body no longer matches the file.
- **Updater notes:** only the version section. It is trimmed, ends at the next
  level-2 heading, must be non-empty, and must not exceed 64 KiB in UTF-8.
  CRLF files are normalized to LF. The heading itself is not included.

The preflight also requires download links containing `/download/vX.Y.Z/`,
rejects `(add release notes)` placeholders, and on stable versions rejects the
Beta callout and beta download links. Manifest generation reads the local file
and does not call `gh release view` or another release API to source notes.

## Before the VM

1. Set the version in `package.json` and run `npm run sync-version`. It adds the
   `CHANGELOG.md` heading to fill in.
2. For a stable, fold the beta sections of that version into the one stable
   section, and remove the Beta callout and beta download links.
3. Run `npm run changelog:check`.
4. Start the Canary workflow by hand on the release branch
   (`gh workflow run musickit-canary.yml --ref <branch>`), and open the release
   pull request early as a draft, so CI runs on it. Fix what those runs show
   before starting on the VM.
5. Push the release commit to `beta` (`git push origin <branch>:beta`, which
   also creates the branch), or merge the pull request into `main` for a stable.

## Standard flow (Windows release VM)

`npm run b` and `npm run r` replace the local `beta` or `main` branch with
the fetched origin branch, discarding local commits on the target. The current
branch does not need an upstream. `npm run vi` also discards local commits when
syncing to its upstream. These are disposable VM setup commands: they also
discard tracked, staged, and untracked changes without asking, keeping only
ignored files such as `.env`, `node_modules`, and build output. A missing remote
target fails before anything is discarded.

Run the whole flow inside the Visual Studio developer shell: open it with
`npm run wc`, then type the commands below in that shell. The ARM64 build needs
`clang`, which is only on that shell's `PATH`; preflight stops without it.

```text
npm run b                        # beta: sync the VM to origin/beta
npm run r                        # stable: sync the VM to origin/main
npm run release:win              # prerelease:prepare (warning + token renewal when due + preflight + licenses), then release:prepare steps (bootstrap + full test:all + clean artifacts + build session), then release:win:continue
npm run release:win:resume       # after a failure: prerelease:prepare + release:win:continue, reusing the build session (valid 24 h)
```

A draft left over from another commit of the same version stops the preflight.
Delete that draft on GitHub and run again. `release:win -- --skip-check` (betas
only) reuses it instead, and then deletes its uploaded files before moving it.

The native app E2E needs an interactive Windows desktop because OpenSSH runs
commands without one, where WebView2 cannot open a window (`0x80070578`,
"Invalid window handle"). Over SSH, `test:all --require-clean-proof` runs every
other stage and records the native suite as deferred in the proof, never as
verified; only that suite can be deferred. `test:all` and `release-session`
print a reminder. Before `release:publish`, run `npm run test:e2e:app` at a
Windows desktop on the release commit, then `npm run release:verify:e2e`.
Publication independently enforces a passing full-suite report from the exact
commit, complete coverage of every registered scenario with recorded completion
and a passing isolation check per scenario, a clean worktree at build, run, and
publication time, and a matching E2E binary hash. The report expires after 24
hours. Focused scenario runs, SSH runs, old reports without completion
evidence, and reports from dirty or different commits do not count. Non-Windows
hosts still fail.

`release:win:continue` runs: session verify → licenses → draft (single
creator, made before the builds) → Rust targets → x64 + ARM64 NSIS builds (in-build Authenticode via
`bundle.windows.signCommand`, then a skip-if-signed safety pass) → updater
manifest generation → GPG sign + upload → mirror cleaned artifacts to
`AFTER_PACK_LOC` + reset the checkout to the released commit
(`release:finalize`; `finalize-reset.js` refuses when anything besides release
by-products is uncommitted or local commits are unpushed) → draft verification
(installers, checksums, signatures, updater manifests, and
manifest-to-sidecar references).

Each build runs in two parts. `tauri build --no-bundle` compiles with no release
secret in its environment, then `tauri bundle` makes the installer and signs it
with the updater key and the Azure values. The compile step also replaces the
home, Cargo, and checkout paths stored in the binary, and warns if an `.exe`
still holds the profile path. This split has not run on the release VM yet: the
first beta build there proves it.

### After both builds succeeded

The installers are finished and signed under `src-tauri/target`, so do not
rebuild. Fix the cause, then start at the step that failed:

```text
npm run release:updater-manifests
npm run release:sign:gpg         # uploads again; replaces existing assets
npm run release:finalize         # mirror and reset; safe to repeat
npm run release:verify:draft
```

A dropped upload is tried three times before `release:sign:gpg` gives up.
`release:win:resume` also works until the mirror copy is verified, because the
build session is kept until then, but it repeats both builds.

### Unsigned betas

A beta built with `SKIP_WIN_CODESIGN=1` needs `--allow-unsigned-beta` at both
gates. `release:win` runs draft verification without it, so that last step
fails; run it again with the flag:

```text
npm run release:verify:draft -- --allow-unsigned-beta
npm run release:publish -- --allow-unsigned-beta
```

Stable releases are always signed.

### Publishing

Run `release:publish` where the E2E report is, in the checkout that ran
`npm run test:e2e:app`. That machine needs:

- `gh auth login`;
- `GPG_RELEASE_FINGERPRINT` or `GPG_KEY_ID` in `.env`, with the release public
  key in its keyring;
- `AZURE_ARTIFACT_SIGNING_PUBLISHER` and `AZURE_ARTIFACT_SIGNING_PUBLISHER_DN`
  in `.env`, unless publishing with `--allow-unsigned-beta`.

It refuses a missing one before it checks anything else. Alternatively, copy
that run's folder under `e2e-artifacts/` into the VM checkout at the same commit
and publish there.

After every platform job finishes:

```text
npm run release:publish          # verifies, publishes, then syncs a beta feed after GitHub confirms prerelease
npm run release:verify:published # downloads live updater metadata and validates it
```

For a beta, `release:sign:gpg` (part of `release:win`) uploads all six
manifests to the draft but does not update the live beta feed, so beta users
are never offered an update whose installer is still a private draft.
`release:publish` syncs the four beta manifests to `/releases/latest` only
after GitHub confirms the published prerelease. If a sync fails, retry it with
`npm run release:sync-beta-manifests`; that recovery command also refuses to
run until the beta tag is published.

For a stable release, `release:publish` checks for a newer published beta after
it publishes. Stable publishing moves `/releases/latest` to the stable version,
so a newer beta would fall back to the stable feed. If one exists, the publish
fails after the stable release is published, naming the beta. Check out that
beta tag and run `npm run release:sync-beta-manifests` to restore the beta feed.

## Updater channels and manifest assets

Arlet uses three application choices: **Auto** (the default), **Stable**, and
**Beta**. Auto follows the installed build: stable builds poll stable feeds and
`-beta.N` builds poll beta feeds. Stable and Beta explicitly select their
corresponding feed regardless of the installed version.

Each release generates six target-specific manifests:

```text
latest-windows-x86_64.json             latest-windows-aarch64.json
latest-windows-beta-x86_64.json        latest-windows-beta-x86_64-nsis.json
latest-windows-beta-aarch64.json       latest-windows-beta-aarch64-nsis.json
```

The stable generic files contain both the generic and NSIS target keys. The
beta generic files do the same, while the `-nsis` files contain only the exact
installer target used by the beta target command. All manifests use Tauri's
`pub_date` field and reference the signed installer asset on the exact release
tag.

Stable releases upload all six files to the published stable release, which
is GitHub's `/releases/latest` alias. Beta releases upload all six files to
their prerelease tag; signing leaves the live beta feed unchanged, and
`release:publish` transactionally copies the four beta manifests onto the
latest stable release only after the prerelease is published (the recovery
command does the same after verifying the beta is published). A GitHub asset
lock, staging names, adjacent rename swap, rollback, and orphan cleanup
protect the live beta feed while multiple release VMs are active. If
publication, the post-publish sync, or the feed swap itself is interrupted
(lost connection, killed process), run this from the beta's checkout:

```text
npm run release:sync-beta-manifests
```

An interrupted run can leave the lock asset `arlet-beta-manifest-sync-lock` on
the latest stable release. The next sync then waits and gives up with "Timed out
waiting for another beta-manifest synchronization". After confirming that no
release VM is syncing, delete that one asset and run the sync again:

```powershell
gh release delete-asset <latest stable tag> arlet-beta-manifest-sync-lock --repo BurntToasters/Arlet
```

The recovery command requires the beta tag to be published, cryptographically
verifies every referenced updater installer against the pinned Tauri public key
and its sidecar, and refuses to run until a published stable `/releases/latest`
exists. This stable-first gate prevents a beta from becoming the stable feed by
accident.

## Withdraw a bad release

Installs that already have the bad version stay on it until a higher version
ships. If the minimum-version floor was raised to it, lower the floor first
(step 6, Rollback).

**Stable.** Make the previous stable the latest one again. The stable and beta
feeds are read from whichever release is latest.

```powershell
gh release edit <previous stable tag> --latest --repo BurntToasters/Arlet
npm run release:check-feed
```

**Beta.** Put the four beta manifests of the last good release back on the
latest stable release. `release:sync-beta-manifests` refuses an older version,
so this is done by hand.

```powershell
gh release download <last good tag> --repo BurntToasters/Arlet --pattern "latest-windows-beta-*.json" --dir release/withdraw
gh release upload <latest stable tag> (Get-ChildItem release/withdraw/*.json) --clobber --repo BurntToasters/Arlet
npm run release:check-feed
```

If the last good release is the latest stable itself, its own beta manifests
were overwritten: take them from the `AFTER_PACK_LOC` mirror instead. Then mark
the bad beta as a draft (`gh release edit <bad tag> --draft`), so that a later
stable publish does not ask for it to be synced again.

## Rules

- Never trust "upload succeeded": every publish is followed by a live
  download-and-validate step.
- A valid updater signature is not an Authenticode signature and vice versa;
  the pipeline checks both. Draft/live verification cryptographically checks
  every Tauri updater artifact against the public key pinned in
  `src-tauri/tauri.conf.json`, checks that every manifest signature matches the
  corresponding `.sig` sidecar, and validates complete `SHA256SUMS` coverage
  plus the detached `SHA256SUMS.asc` signature. Draft verification also
  verifies the `.asc` signature of every installer, `.sig`, and manifest.
- Never put `.p8` keys, Apple credentials, Authenticode credentials, or the
  updater private key in routine CI. CI builds unsigned smoke artifacts only.
- Release steps run with `.env` loaded. Children that run cargo or third-party
  code get an environment without release secrets
  (`scripts/safe-child-env.cjs`), except for what a signing step needs.
  `tauri:dev` and `tauri:build` follow the same rule through
  `scripts/tauri-launch.js`.
- Release sessions expire after 24h and are bound to the exact
  commit/toolchain/lockfiles; stale sessions must not be resumed.

## Recurring duties

These fail silently if nobody watches them, so they are scheduled or
written down here.

- **Republish the hosted token before it expires.** Apple caps a token at 180
  days. `prerelease:prepare` renews the live file at 60 days or fewer. The
  `hosted-token` job in the `Canary` workflow
  (`.github/workflows/musickit-canary.yml`) runs `npm run token:check` every
  Monday and fails below 45 days left. A failing run still leaves about 38
  days to renew, so run `npm run token:publish` without a release. When the
  token expires, every installed copy stops playing until the file is
  republished. Arlet picks up a renewed token at its next restart, or at once
  through the Reconnect button.
- **Watch for MusicKit changes.** Apple updates MusicKit JS in place. The same
  workflow runs the native E2E weekly; its "live MusicKit keeps every API
  Arlet relies on" check lists anything Apple removed.
- **Watch the live updater feed.** The `Weekly checks` workflow
  (`.github/workflows/weekly-checks.yml`) runs `npm run release:check-feed` and
  fails when the published feed is incomplete, an installer cannot be
  downloaded, or a feed serves a version below the minimum-version floor. It
  needs no keys, so run it by hand after any manual change to release assets.
  The same workflow runs the npm and cargo audits.
- **Watch the hosted signed files.** The `hosted-token` job in the `Canary`
  workflow also checks weekly that the hosted token and the minimum-version
  policy still have valid signatures.
- **Keep the updater key backed up.** If `TAURI_SIGNING_PRIVATE_KEY` is lost,
  existing installs can never auto-update again. The same key signs the hosted
  MusicKit token and minimum-version policy, so losing it also prevents token
  renewal and policy changes. Existing cached MusicKit tokens remain usable
  only until expiry (180 days maximum). Confirm the offline backup whenever the
  release VM is rebuilt. Rotating the Apple Media Services `.p8` key only
  changes the JWT minting key; it does not rotate the Tauri updater trust root.
- **Recovering a bad hosted token.** Follow the recovery steps in step 5 above.
  Do not rely on republishing an older file.

## Dependency updates

`npm run u` updates npm and Cargo packages. `.cargo/config.toml` holds Cargo to
versions at least 3 days old, also for `cargo add` and `cargo update`. A plain
`cargo update` can therefore move a locked version younger than that back to an
older one; check the `Cargo.lock` diff. For an urgent fix, name each young crate
that is needed:

```text
node scripts/cargo-safe-update.mjs --manifest-path src-tauri/Cargo.toml --allow-young name@version --reason "why" -p name --precise version
```

## Changing the release tooling

The scripts under `scripts/` that build, sign, verify, and publish releases
are feature-complete. Change them only to fix a bug or follow a GitHub or
Tauri change. When you do touch them, prefer removing a check that another
step already makes over adding a new one, and keep `npm run test:scripts`
green.
