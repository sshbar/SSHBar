<p align="center"><img src="build/icon.png" width="96" alt="SSHbar icon"></p>

# SSHbar

**SSH + *bar*, Romanian for pub: the place where all your servers meet.**

A cross-platform SSH client for Linux, Windows, macOS (beta) and Android: terminal, file manager, port forwarding, jump hosts, live server stats and the screens of your VMs (Proxmox consoles and VNC). It integrates with Proton Pass and syncs between your devices through an encrypted file, with no server or account.

<p align="center"><a href="docs/media/hero.png"><img src="docs/media/hero.png" alt="SSHbar: a terminal session running htop, with tabs for two servers and live CPU, memory, network and disk stats along the bottom"></a></p>

**[⬇ Download the latest release](../../releases/latest)** · [All versions](../../releases) · [sshbar.dev](https://sshbar.dev)

| Platform | File |
|---|---|
| Linux | `SSHbar-<version>-x86_64.AppImage` (make it executable and run; it can update itself, see below), or `sshbar_<version>_amd64.deb` |
| Windows | `SSHbar-Setup-<version>-x64.exe` (installer) or `SSHbar-<version>-portable-x64.exe` (no install) |
| macOS 12+ (beta) | `SSHbar-<version>-mac-arm64.dmg` for Apple Silicon (M1 and later), `SSHbar-<version>-mac-x64.dmg` for Intel. Unsigned: see [macOS beta](#macos-beta) for how to open it |
| Android 8+ | `SSHbar-<version>-android.apk`: open it on the phone and allow installing from your browser/files app |

The Windows builds aren't code-signed yet, so SmartScreen may warn: choose *More info → Run anyway*.

### macOS beta

The Mac app is a beta: it's built and started automatically on a Mac in GitHub Actions for every release, but it hasn't had much use on real Macs yet. Please [report anything odd](../../issues).

**Opening it the first time.** Drag SSHbar to Applications and open it. macOS says it can't verify the app; click **Done**, then open **System Settings → Privacy & Security**, scroll to *"SSHbar" was blocked…* and click **Open Anyway**. You only do this once. (In the Terminal, `xattr -dr com.apple.quarantine /Applications/SSHbar.app` does the same.)

**Why it isn't signed.** macOS trusts an app without asking only if it is signed with an Apple *Developer ID* certificate and *notarized*, meaning uploaded to Apple, which scans it and vouches for it. Both require the Apple Developer Program, which costs US$99 a year, and unlike for Windows there is no free signing service for open-source projects. Until SSHbar has that, the Mac app carries only an *ad-hoc* signature: it proves the app wasn't altered after it was built, but not who built it, so macOS asks you to confirm once. The code is the same open source as on the other platforms, built by GitHub Actions from this repository, and every release lists SHA-256 checksums of its files. It also means SSHbar can't be in the official Homebrew catalogue yet, because Homebrew only accepts apps macOS opens without a warning.

At startup SSHbar asks GitHub for the latest release and shows a notice with a download link when there is a newer one. The Linux AppImage offers **Update now** instead: it downloads the new AppImage next to the old one, checks it against the release's `SHA256SUMS.txt`, puts it in place of the old file (menu entries that started the old file are pointed at the new one) and asks to restart. Nothing is downloaded or installed until you click. Turn the check off, or run it by hand, under *Settings → About*.

## Features

| | | |
|---|---|---|
| **Cross-platform** | Windows, macOS and Linux (Electron). Installers via electron-builder: NSIS, DMG, AppImage/deb. | <a href="docs/media/android.png"><img src="docs/media/android.png" width="220" alt="The Android app"></a> |
| **Central host list** | Hosts with groups, tags, notes and search. Star your favourites to list them first. Import from JSON or preview new hosts, skipped aliases and unsupported settings from `~/.ssh/config`. Share them between your computers **without a server**, either through an **encrypted sync file** in any folder you already sync, or through **Proton Pass**. | <a href="docs/media/hosts.png"><img src="docs/media/hosts.png" width="220" alt="Host list with groups and tags"></a> |
| **Jump hosts** | Reach private servers through a bastion (ProxyJump). Chains like A → B → C work, every hop's host key is verified, and loops are detected. `ProxyJump` entries in `~/.ssh/config` are mapped when importing. | <a href="docs/media/jump-host.gif"><img src="docs/media/jump-host.gif" width="220" alt="Connecting through a jump host"></a> |
| **Port forwarding** | Local (`-L`), remote (`-R`) and dynamic SOCKS5 (`-D`) forwards, saved per host and optionally started on connect. A Ports tab shows live status and connection counts. Listeners bind to `127.0.0.1` unless you choose otherwise, with a warning. `LocalForward`/`RemoteForward`/`DynamicForward` lines are imported from `~/.ssh/config`. | <a href="docs/media/ports.png"><img src="docs/media/ports.png" width="220" alt="Active port forwards"></a> |
| **Authentication** | Password, SSH key (file, pasted, or from Proton Pass), SSH agent (system, Proton Pass agent, custom socket), plus keyboard-interactive / 2FA prompts. Encrypted keys are supported. If a key is rejected it falls back to asking for a password, like OpenSSH. Agent forwarding can be turned on per host (off by default), so `git` on the server can use your keys. | <a href="docs/media/host-editor.png"><img src="docs/media/host-editor.png" width="220" alt="Host editor with a Proton Pass password"></a> |
| **Proton Pass** | SSHbar fetches passwords and SSH keys on demand via `pass-cli`. You can opt into copying them to an encrypted sync file for phones. The app can start the `pass-cli ssh-agent` daemon. Host sync uses a Proton Pass note. |  |
| **Terminal** | xterm.js with 256 colours and truecolor, clickable links, copy/paste, a right-click menu (or PuTTY-style right-click copy/paste, if you prefer), multiple tabs and reconnect. Closing a connected tab, or quitting with connections open, asks first. When a connection drops (network change, sleep, server restart) it reconnects by itself in the same tab, keeping the scrollback. Search the scrollback with `Ctrl+Shift+F` (`⌘F` on macOS). | <a href="docs/media/hero.png"><img src="docs/media/hero.png" width="220" alt="Terminal with live stats"></a> |
| **Snippets** | Saved commands, pasted or run in the current session from a palette (`Ctrl+Shift+S`). Multi-line snippets use bracketed paste. Snippets sync along with your hosts. While you type a command, matching snippets are offered after 3 letters (`sudo apt up` → `sudo apt update`, `sudo apt upgrade`): pick one with `↑` `↓` and `Enter`, click it, or tap it on Android. It is only filled in, you run it. Off switch under *Settings → Terminal*. | <a href="docs/media/snippet-palette.png"><img src="docs/media/snippet-palette.png" width="220" alt="Snippet palette"></a> |
| **File manager** | Dual-pane local ↔ remote SFTP browser. Drag & drop between panes or from the OS, upload/download of files *and folders*, rename, new folder, delete, and a transfer queue with progress, speed and cancel. If names conflict, keep both copies, skip conflicts in a batch, or confirm replacement. **Edit** opens a remote file in your own editor (choose one in Settings), and every save is uploaded back, with a warning if the file changed on the server meanwhile. | <a href="docs/media/files.png"><img src="docs/media/files.png" width="220" alt="Dual-pane file manager"></a> |
| **Remote desktop** | A session's **Desktop** tab shows a VM's screen through the SSH connection. On a Proxmox VE host it lists the node's VMs and opens a VM's own console, the one the Proxmox web UI shows, so nothing is installed in the VM (log in as root, or as a user allowed to run `sudo qm` without a password). It can also open any VNC server the server can reach (TigerVNC, x11vnc, wayvnc…), tunnelled like `ssh -L`. Fit-to-window or actual size, Ctrl+Alt+Del, and typing the clipboard's text for password fields. On Android: tap to click, two-finger tap to right-click, and a key row with Ctrl, Alt and Win above the keyboard. Drawn by [noVNC](https://github.com/novnc/noVNC). |  |
| **Live stats (bottom panel)** | CPU % with sparkline, RAM (and swap), network ↓/↑ throughput, disk usage per mount, load average and uptime. Read from `/proc` over the existing connection, so nothing is installed on the server. |  |
| **Security** | Trust-on-first-use host key verification with a loud warning when a key changes. `~/.ssh/known_hosts` is honoured (read-only). Secrets saved on a device are encrypted with the OS keychain. Sandboxed renderer with a strict CSP. |  |

## See it in action

**Snippet suggestions while you type.** After three letters, matching snippets appear by the cursor. Pick one and it is filled in; you still press Enter to run it.

<p align="center"><img src="docs/media/snippet-suggestions.gif" width="760" alt="Typing sudo apt up shows sudo apt update and sudo apt upgrade; the first is picked with the arrow keys and filled in"></p>

**A private server through a jump host.** `app-1` is only reachable from inside the network, so SSHbar goes through `bastion` first and checks each server's host key on the way.

<p align="center"><img src="docs/media/jump-host.gif" alt="Clicking Connect on app-1, trusting its host key, and getting a shell on it through the bastion"></p>

**Upload a folder** and follow it in the transfer queue.

<p align="center"><img src="docs/media/file-transfer.gif" alt="Selecting the shop-release folder on this computer and uploading it to the server, with a progress bar"></p>

The screenshots are of the Linux app, made by [`scripts/demo-linux.sh`](scripts/demo-linux.sh) against throwaway demo servers in Docker, with made-up hosts and files.

## Building from source

```bash
npm install
npm run dev          # run with hot reload
npm run build && npm start   # run the production build
```

Requires Node 20+ (tested with Node 24). With npm 11 the Electron binary downloads on first run.

## Importing from Termix

**Hosts → Import** accepts a Termix host export directly. Folders become groups, and usernames from Termix credentials are kept. Termix exports contain no passwords or keys, so password hosts ask on first connect (tick *Save on this device*). Hosts that used a key get a note naming the Termix credential.

To give all key-based hosts a Proton Pass SSH key in one go, convert first:

```bash
node --no-warnings scripts/convert-termix.mjs termix-hosts.json sshbar-hosts.json --pp-key "Personal/My SSH Key"
```

Then import `sshbar-hosts.json`. Only the Proton Pass item reference is written, never the key. Importing the same hosts twice skips the duplicates.

## Sharing hosts between devices (no server)

### Encrypted sync file (recommended)

**Settings → Encrypted sync file → Create sync file…** and save it in a folder that syncs between your computers: Dropbox, OneDrive, iCloud Drive, Google Drive, Syncthing, Proton Drive, a NAS share, or a USB stick. Choose a master password. On your other computers, use **Use existing sync file…** and enter the same password.

- The file is a JSON envelope: scrypt (N=2¹⁷, r=8) derives a key from the master password, and AES-256-GCM encrypts the content. The header is authenticated too. Without the password the file shows nothing, not even host names.
- It can include the passwords, keys and passphrases you saved on a device (on by default, per-device toggle). A device with the toggle off still leaves other devices' secrets in the file alone.
- Every device keeps its own local copy and works offline. When the file changes, it merges per host (newest edit wins, deletions propagate). It notices changes through a file watcher, plus a 30 s poll for network shares.
- The master password can be remembered in the OS keychain, so you type it once per device. After a password change, other devices show "locked" until you enter the new one.
- An existing file is never overwritten. Pointing a new device at it with the wrong password just fails.

### Proton Pass sync

See below. The host list goes into a Proton Pass note, and secrets stay as references to Proton Pass items.

## Proton Pass integration

Install the [Proton Pass CLI](https://proton.me/pass) and log in once in a terminal:

```bash
pass-cli login
```

Then in **Settings → Proton Pass**, press *Check*. GUI apps on macOS don't inherit your shell `PATH`, so SSHbar also looks in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. If `pass-cli` lives somewhere else, set the full path there.

| What | How it's used |
|---|---|
| Password from Proton Pass | In the host editor choose *Password → Proton Pass* and pick a Login item. At connect time SSHbar runs `pass-cli item view --output json` and uses the item's password. |
| SSH key from Proton Pass | Choose *SSH key → Proton Pass* and pick an SSH Key item. If the key is encrypted, a custom field named `passphrase` on the item is used automatically. Otherwise you're asked once, and can save the passphrase on the device. |
| Proton Pass SSH agent | Choose *SSH agent → Proton Pass agent*. SSHbar runs `pass-cli ssh-agent daemon start --socket-path …` if the agent isn't running. |
| Host sync | **Settings → Sync hosts through Proton Pass** → pick a vault. SSHbar creates a note named **"SSHbar Sync"** and stores the host list in its `sshbar_hosts` field (gzip+base64 when large). Each device merges per host, newest change wins, and deletions propagate. |

The Proton Pass note contains host details, snippets and **references** to credentials. SSHbar keeps fetched passwords and keys in memory by default.

**Share Proton Pass keys and passwords with my phones** copies the credentials your hosts use into the selected encrypted sync file. Any device that can unlock that file can read those copies. The option starts off each time you set up file sync, independently of the checkbox for locally saved credentials. To remove copies from the current file, switch off sharing and let sync finish before disconnecting the file. Disconnecting alone leaves the file intact.

## Where data lives

All files are in the app data directory (`~/.config/SSHbar` on Linux, `%APPDATA%\SSHbar` on Windows, `~/Library/Application Support/SSHbar` on macOS). They're written atomically with mode `0600`.

| File | Contents |
|---|---|
| `hosts.json` | Host list plus deletion tombstones (for sync). No secrets. |
| `secrets.json` | Passwords, keys and passphrases you chose to *save on this device*, encrypted with Electron `safeStorage`: macOS Keychain, Windows DPAPI, or libsecret/KWallet on Linux. If Linux has no keyring, saving is disabled instead of falling back to plain text. |
| `known_hosts.json` | Host keys you trusted in SSHbar. |
| `settings.json` | Preferences. |
| `editing/` | Private working copies of files opened in your editor. SSHbar removes unchanged and successfully uploaded copies when the session ends. If an upload could not be confirmed, the next launch offers to show the remaining copies for recovery. |
| *your sync file* | Optional, wherever you put it. Encrypted with your master password. |

Set `SSHBAR_DATA_DIR` to use a different directory, for example for a portable install or tests.

## Packaging

| Command | Output (in `dist/`) |
|---|---|
| `npm run dist:linux` | `SSHbar-<version>-x86_64.AppImage`: a single executable (`chmod +x`, then run). `sshbar_<version>_amd64.deb`: installs to `/opt/SSHbar` with a `sshbar` command, a menu entry and the AppArmor profile Ubuntu 24.04+ needs. |
| `npm run dist:win:docker` | `SSHbar-Setup-<version>-x64.exe` (installer with Start-menu and desktop shortcuts and an uninstaller) and `SSHbar-<version>-portable-x64.exe` (no install). Built on Linux inside electron-builder's official Docker image, which brings its own Wine. |
| `npm run dist:win:portable` | Only the portable `.exe`. Needs no Wine or Docker. |
| `npm run dist:win` | Both Windows files, when run on Windows (or Linux with Wine installed). |
| `npm run dist:mac` | `SSHbar-<version>-mac-arm64.dmg` and `-mac-x64.dmg`. Build on macOS. Ad-hoc signed only (no Apple Developer ID yet), so see [macOS beta](#macos-beta). |
| `npm run dist:all` | Linux and Windows packages in one go. |

The Windows executables aren't code-signed, so SmartScreen shows *"Windows protected your PC"* on first run (*More info → Run anyway*). Set `CSC_LINK`/`CSC_KEY_PASSWORD` (or Azure Trusted Signing) to sign them.

## Tests

```bash
npm test             # unit tests: stats parser, known_hosts, sync merge, encrypted sync file (multi-device), ssh_config import, Proton Pass parsing
npm run test:it      # starts OpenSSH servers in Docker (scripts/it-server.sh) and runs SSH/SFTP/jump-host integration tests
npm run test:smoke   # headless Electron run: connect, type in the terminal, open files/settings, save screenshots
                     # set ELECTRON_RENDERER_URL=<vite dev server url> to run it against React dev mode (StrictMode)
SSHBAR_PP_LIVE=1 npx vitest run test/protonpass.live.test.ts   # read-only checks against your real pass-cli
```

On Windows, Hyper-V may reserve port 2222: start the servers on another one, e.g. `SSHBAR_IT_PORT=22022 scripts/it-server.sh`, and pass `SMOKE_PORT=22022` to the smoke run.

### README screenshots

```bash
scripts/demo-servers.sh        # Docker: "bastion" on 127.0.0.1:22 (SSHBAR_DEMO_PORT to change) and "app-1" behind it
scripts/demo-linux.sh          # the Linux app in Docker, on a virtual display: writes docs/media/*.png and *.gif
node scripts/demo-android.mjs  # docs/media/android.png from a debug build on an emulator or phone (adb + ffmpeg)
scripts/demo-servers.sh stop
```

`demo-linux.sh` builds its runner image once (about 600 MB of downloads: Node, Electron for Linux, its libraries, ffmpeg and fonts) and works the same from Linux, macOS or Windows. `npm run demo` runs the same script on this computer instead, in a window, for about a minute (needs ffmpeg for the GIFs).

Everything shown is demo data: a fresh data folder with made-up hosts and snippets, and a demo folder standing in for "this computer", so your own hosts, keys and files never appear. `bastion.example.com` is pointed at the demo container inside the demo process only.

The integration suite covers port forwarding (local, remote and SOCKS5 with server-side name resolution, auto-start, port-in-use errors), jump hosts (to a server that is only reachable through the bastion), password, retry and cancel, plain and encrypted keys, keys from Proton Pass, key-to-password fallback, host-key change detection, connection-refused errors, live stats, and SFTP folder upload/download round-trips with byte-level comparison and cancellation. Host sync runs against a fake `pass-cli` (`test/fixtures/fake-pass-cli.mjs`) that simulates two devices.

## Architecture

```
src/
  shared/            types + the preload API contract (SSHbarApi)
  main/              Electron main process (all network, file and secret access)
    index.ts         window, IPC handlers (sender-checked), prompt broker, sync scheduling
    ssh/session.ts   one SSH connection: auth state machine, host-key check, shell, stats channel, SFTP channels
    ssh/stats.ts     remote stats script + /proc parser (CPU/RAM/net deltas, df)
    ssh/sftp.ts      SFTP helpers and transfer planning
    transfers.ts     transfer queue (3 parallel jobs, each on its own SFTP channel so cancel = close channel)
    protonpass.ts    pass-cli wrapper (execFile, never a shell)
    sync.ts          Proton Pass host sync (merge, tombstones, compression)
    sshconfig.ts     ~/.ssh/config import (Include, wildcards, first-match-wins)
    store/           hosts, encrypted secrets, settings, known hosts
  preload/index.ts   contextBridge → window.sshbar
  renderer/src/      React UI (zustand store, xterm terminal, file panes, stats bar, dialogs)
```

The renderer runs sandboxed with `contextIsolation` and has no Node access. Saved secrets never travel to it. Terminal output goes over IPC straight into xterm, bypassing React state.

## Known limitations / next steps

- `ProxyCommand` isn't supported; imported hosts that use it get a note. The SOCKS proxy supports SOCKS5 CONNECT only (no SOCKS4, no UDP).
- Live CPU/RAM/network stats need a Linux server. macOS/BSD hosts show disk usage only.
- The app runs on Windows 11 (checked from a build), but the Windows installer and portable `.exe` haven't been tried by hand yet. The macOS app is a beta: it's built, checked and started on a Mac in CI, but hasn't had much use on real Macs, and it isn't signed by Apple yet ([why](#macos-beta)).
- Proton Pass sync was tested against a simulated CLI. Its write commands (`item create note`, `item update --field`) come from `pass-cli --help` but haven't been run against a real vault yet.
- Android doesn't have the file manager (so no remote editing), port forwarding, agent forwarding or imports yet. Its NAS option needs SMB 2 or newer and a username for SMB 2-only servers. No split panes or broadcast-to-many-sessions.

## Releases

Pushing a version tag builds and publishes a release automatically ([`.github/workflows/release.yml`](.github/workflows/release.yml)):

```bash
git tag v0.2.0 && git push origin v0.2.0
```

GitHub Actions runs the tests, builds Linux (AppImage, .deb), Windows (installer, portable), macOS (DMG for Apple Silicon and Intel, after a smoke test on a Mac) and Android (signed APK) on native runners, and attaches the files and a `SHA256SUMS.txt` to a new release named after the tag. Each file also gets a [build attestation](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations): `gh attestation verify <file> -R sshbar/SSHBar` confirms it was built by this workflow from this repository. The Android signing key is only handed to `apksigner` after Gradle has finished, and the signed APK must match the release certificate. The workflows pin every action to a commit; Dependabot proposes updates monthly.

The APK is signed with the project's release key, supplied as repository secrets (Settings → Secrets and variables → Actions): `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD` and `ANDROID_KEY_ALIAS`. Without them the release still publishes, just without the APK. Keep the keystore backed up: updates only install over an app signed with the same key. The version inside the apps comes from the tag. A tag with a suffix such as `v0.2.0-beta.1` is published as a pre-release.

## Android app

The phone app shares the desktop's screens and its host model, with SSH done natively by [sshj](https://github.com/hierynomus/sshj). It has terminal, live stats, the remote desktop, jump hosts, password, key and 2FA logins, snippets, and the encrypted sync file, either on a NAS share it opens itself (SMB 2/3 through [smbj](https://github.com/hierynomus/smbj)) or through Android's file picker. To get your desktop hosts on the phone:

1. On the computer: **Settings → Encrypted sync file**. Hosts that use Proton Pass keys or passwords need **Share Proton Pass keys and passwords with my phones** turned on, because phones have no Proton Pass CLI.
2. On the phone: **Settings → Encrypted sync file**, then
   - file on a NAS or Windows share: **On a NAS (SMB)…** Enter the NAS address, share, username and password (or paste a path like `\\192.168.0.10\share\folder`), tap through to the file and enter the master password. SMB 3 connections are encrypted.
   - file in a cloud drive: **Use existing sync file…** and tap ☰ in the picker to see Drive, Dropbox, OneDrive and Proton Drive. An app that is missing there may have been switched off by Android for not being used: turn it back on in the phone's **Settings → Apps**.

Android Keystore protects saved credentials. A key pasted as a phone override for a computer's key file or Proton Pass item, credentials remembered at a connection prompt, and NAS passwords stay on the phone. Ordinary credentials explicitly saved in the host editor can sync when **Include passwords and keys saved on this device** is enabled. Updating SSHbar cannot recall credentials from older sync files or other devices.

A row of keys sits above the soft keyboard: Esc, Tab, arrows, Home/End, PgUp/PgDn and sticky **Ctrl** and **Alt**. While Ctrl is on, a second row offers the usual shortcuts as buttons (in nano: **^X** Exit, **^O** / **^S** Save, **^W** Find, **^K** Cut, **^U** Paste…), or type the letter on the keyboard.

Debug builds install as a separate app ("SSHbar dev", `com.nicuorlov.sshbar.dev`) next to the released one. `scripts/smb-server.sh` starts a disposable Samba server for testing the NAS option (`adb reverse tcp:4450 tcp:4450`, then address `127.0.0.1:4450`).

Building from source:

```bash
JAVA_HOME=<JDK 21> ANDROID_HOME=<Android SDK> npm run android:apk   # debug APK in android/app/build/outputs/apk/debug/
```

## Contact & license

Made by Nicolae Orlov, [nicuorlov.com](https://nicuorlov.com), contact@nicuorlov.com. Report security issues privately as described in [SECURITY.md](SECURITY.md).

Released under the [MIT license](LICENSE). The remote desktop viewer bundles [noVNC](https://github.com/novnc/noVNC) unmodified, under its own [MPL 2.0 license](https://github.com/novnc/noVNC/blob/master/LICENSE.txt).

