# Releasing FTM

One version covers the whole workspace (`ftm`, `ftmd`, `ftm-core`, the app) and `app/package.json`. The app takes its
version from Cargo, so `tauri.conf.json` has none.

## Cut a release

From an up-to-date `main` with a clean tree:

```sh
cargo release 0.1.0      # dry run: check the version bump, the changelog and the tag
cargo release 0.1.0 -x   # do it
```

Pass a level (`patch`, `minor`, `major`) in place of the version if you like. With `-x`, cargo-release:

1. sets the version in every crate and in `Cargo.lock`,
2. runs `scripts/release.sh`, which syncs `app/package.json` and `app/package-lock.json` and writes `CHANGELOG.md`
   with git-cliff (`cliff.toml` groups commits by the scope in `type(scope):`, see
   [CONTRIBUTING.md](CONTRIBUTING.md#commits)),
3. commits `chore(release): prepare for release <version>`, tags `v<version>` and pushes both.

Nothing is published to crates.io.

The tag starts `.github/workflows/release.yml`:

- **draft**: checks the tag matches the workspace version and creates a draft release whose notes are git-cliff's
  section for that tag.
- **build** (`.github/workflows/build.yml`, shared with the nightly): macOS aarch64 and x86_64 (`.dmg`, signed ad hoc), Linux x86_64 and aarch64 on Ubuntu 22.04 (`.deb`,
  `.rpm`). `scripts/sidecars.sh` builds `ftm` and `ftmd` for the target first, and `tauri.bundle.conf.json` bundles
  them next to `ftm-app`: in `FTM.app/Contents/MacOS` and in `/usr/bin`.
- **publish**: once every asset is up, makes the release public.
- **homebrew**: renders `packaging/homebrew/ftm.rb` with the `.dmg` checksums and pushes it to
  [Frazzer951/homebrew-ftm](https://github.com/Frazzer951/homebrew-ftm) as `Casks/ftm.rb`.
- **arch** (`.github/workflows/arch.yml`): renders `packaging/aur/ftm/PKGBUILD` with the source tarball's checksum and
  `packaging/aur/ftm-bin/PKGBUILD` with the `.deb` checksums, attaches them to the release as `PKGBUILD-ftm` and
  `PKGBUILD`, and pushes both with a fresh `.SRCINFO` to
  [Frazzer951/pkgbuilds](https://github.com/Frazzer951/pkgbuilds) (see below). It pushes them to the AUR too, but only
  when the repository variable `AUR_PUBLISH` is `true`. It isn't yet: there is no AUR account.

A pre-release tag (`v0.1.0-rc.1`) runs the same build and publishes a GitHub pre-release, but the homebrew and arch jobs
push nothing: they render the cask and PKGBUILDs and upload them as workflow artifacts (the PKGBUILDs are attached to
the pre-release too). Use one to try the pipeline.

If a build fails, fix it on `main`, delete the draft release and the tag (`git push origin :v<version>`), and cut the
release again.

## Nightlies

`.github/workflows/nightly.yml` builds **FTM Nightly** from `main` on every push to it. Pushes queue: one runs at a
time, and only the newest waiting push is kept. A release pushes its version-bump commit to `main` along with the tag,
so it also starts a nightly, built at the next patch. Run it by hand from Actions → Nightly → Run workflow (on `main`).
A run skips the build when `main` is still at the commit of the last nightly; tick *force* to build it anyway.

- **Version**: the patch after the committed version, the UTC date and the workflow's run number,
  `0.1.2-nightly.20261014.7`, so each nightly sorts above the last release and every nightly before it, however many
  run in a day. A committed pre-release keeps its core version: `0.2.0-rc.1` gives `0.2.0-nightly.<date>.<run>`.
  `scripts/set-version.sh` stamps it into the build; nothing is committed.
- **Identity**: the build sets `FTM_CHANNEL=nightly`, read by `ftm-core` at compile time, and merges
  `tauri.nightly.conf.json`: the app is `FTM Nightly.app` (`dev.frazzer.ftm.nightly`) and `ftm`, `ftmd` and the app
  default to `<cache or XDG_RUNTIME_DIR>/ftm-nightly/ftmd.sock`, so it runs its own daemon, panes and session state
  next to the stable one. `FTM_SOCKET` still overrides it. `~/.config/ftm` (settings, themes, repo setup) and the
  worktrees dir are shared.
- **Release**: a GitHub pre-release tagged `v<version>`, never marked latest. Only the newest 5 are kept; older ones
  and their tags are deleted, as are drafts left by failed runs.
- **Homebrew**: renders `packaging/homebrew/ftm@nightly.rb` and pushes it to the tap as `Casks/ftm@nightly.rb`
  (`brew install --cask frazzer951/ftm/ftm@nightly`), which links the CLI as `ftm-nightly`. It never touches
  `Casks/ftm.rb`.
- **PKGBUILD**: renders `packaging/aur/ftm-nightly-bin/PKGBUILD` with the nightly `.deb` checksums and attaches it to
  the pre-release as `PKGBUILD`, after publishing, as arch.yml does for `ftm-bin`. It is never pushed to the AUR;
  it is what the app's update check installs on the nightly channel. pacman's version can't contain `-`, so
  `0.1.4-nightly.20261014.11` becomes `0.1.4_nightly.20261014.11`. `vercmp` orders that after every earlier nightly and
  after the previous stable release. `ftm-nightly-bin` and `ftm-bin` both provide `ftm` and conflict with each other,
  so installing one asks to remove the other.

The Linux `.deb` and `.rpm` are attached too. They install the same `/usr/bin` paths as stable, so on Linux you have
one channel or the other, never both. The package is `ftm-nightly` against stable's `ftm`, and each declares the other
in `Conflicts` plus `Replaces` (deb) or `Obsoletes` (rpm) (`bundle.linux` in `tauri.conf.json` and
`tauri.nightly.conf.json`). So `apt install` or `dnf install` of either one removes the other and doesn't fail on
the shared files. Switching channels gives you a fresh daemon and fresh sessions. The running ftmd sees the other
channel's build in `--handshake` and doesn't hand over to it. It keeps serving its panes on its own socket until it
exits, and the new channel's app and CLI start a daemon on theirs.

To build one locally: `scripts/set-version.sh <version>`, then with `FTM_CHANNEL=nightly` exported run
`scripts/sidecars.sh` and `npx tauri build --config src-tauri/tauri.bundle.conf.json --config
src-tauri/tauri.nightly.conf.json` in `app`. Revert the stamped manifests afterwards.

## Secrets

Repository secrets in Settings → Secrets and variables → Actions:

| Secret | What |
|---|---|
| `HOMEBREW_TAP_TOKEN` | A fine-grained token with Contents: read and write on `Frazzer951/homebrew-ftm` only, used by the release and nightly workflows |
| `PKGBUILDS_SSH_PRIVATE_KEY` | The private half of a deploy key with write access on `Frazzer951/pkgbuilds`, used by `arch.yml` |
| `AUR_SSH_PRIVATE_KEY` | Not set yet; see [Publishing to the AUR](#publishing-to-the-aur-not-yet-on) |

## Arch packages

| Package | What |
|---|---|
| `ftm` | compiles the release's source tarball on the installing machine, with that machine's `makepkg.conf` flags |
| `ftm-bin` | repackages the release's `.deb` |

Both install the same files, so they conflict with each other and with `ftm-nightly-bin`. `ftm-bin` must not have
`provides=('ftm')`: paru takes the first PKGBUILD in the repository whose name or `provides` matches, so `paru -S ftm`
could build `ftm-bin` instead. `ftm` installs its files by hand rather than through Tauri's bundler: when the bundle
gains a file (an icon, a sidecar) or the `.desktop` entry changes, update `package()` in `packaging/aur/ftm/PKGBUILD`
too.

[Frazzer951/pkgbuilds](https://github.com/Frazzer951/pkgbuilds) is a paru PKGBUILD repository: `<package>/PKGBUILD` and
`<package>/.SRCINFO` on `main`. Each stable release commits `ftm <version>` to it. The job does nothing if the files
are unchanged, and it never replaces a newer version with an older one.

To publish an existing release again, or to seed the repository, run Actions → Arch packages → Run workflow with the
version, or:

```sh
gh workflow run arch.yml -f version=0.1.32
```

It uses the templates of the branch it runs on, so a packaging fix on `main` can go out without a new release; bump
`pkgrel` in the template for that, and set it back to 1 for the next release.

To test a template, render it into an empty directory and build it there, without installing:

```sh
scripts/render-package.sh source packaging/aur/ftm/PKGBUILD \
  https://github.com/Frazzer951/ftm/archive/v<version>.tar.gz <version> > <dir>/PKGBUILD
cd <dir> && makepkg -s
```

## Publishing to the AUR (not yet on)

Neither package is on the AUR yet: there is no account to maintain them, and AUR registration is closed. The AUR keeps
one git repository per package, so `arch.yml` pushes the same rendered files to each. To turn publishing on:

1. Make an account at <https://aur.archlinux.org/register> once registration reopens.
2. Make a key just for this: `ssh-keygen -t ed25519 -C ftm-ci -f ~/.ssh/aur_ftm -N ''`. Paste
   `~/.ssh/aur_ftm.pub` into My Account → SSH Public Key, and `~/.ssh/aur_ftm` into a new repository secret,
   `AUR_SSH_PRIVATE_KEY`.
3. Set the repository variable `AUR_PUBLISH` to `true` (Settings → Secrets and variables → Actions → Variables).
4. Create the packages. The AUR creates a package the first time anyone pushes to a new name, so the next release does
   it, or run `arch.yml` for the latest release to do it now. If that push is refused, push by hand, for `ftm` and
   `ftm-bin` alike:

   ```sh
   git clone https://github.com/Frazzer951/pkgbuilds.git
   GIT_SSH_COMMAND='ssh -i ~/.ssh/aur_ftm' git clone ssh://aur@aur.archlinux.org/ftm.git
   cp pkgbuilds/ftm/{PKGBUILD,.SRCINFO} ftm/
   cd ftm
   git add PKGBUILD .SRCINFO && git commit -m "ftm <version>"
   GIT_SSH_COMMAND='ssh -i ~/.ssh/aur_ftm' git push origin master
   ```

   Later releases update them from CI. Then add `paru -S ftm` without the `paru.conf` section to the README's Arch
   section.

## Signing

macOS builds are signed ad hoc, not notarized. The cask strips the quarantine attribute after install, so Gatekeeper
lets it open. A `.dmg` downloaded by hand needs `xattr -dr com.apple.quarantine /Applications/FTM.app` after copying
the app.
