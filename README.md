# Codex Web

[中文](README_CN.md)

A lightweight web client for Codex running on your development machine, accessible locally or remotely. Use a desktop or mobile browser to manage projects, continue native Codex Threads, inspect live execution and Git changes, and respond to approvals. The official standalone Codex CLI handles agent execution and conversation history; the Web service uses the host user's Codex login.

Deploy a lightweight service and use one clean interface on desktop and mobile. Build on the familiar native conversation experience with live execution, approvals, file previews, and Git changes in one workspace. Paginated history, connection recovery, and retained drafts make everyday work smoother, locally and remotely.

Your development machine remains in control of execution, credentials, and native conversations. Manage your own remote endpoint through private HTTPS, without a project-operated account or cloud relay. Model requests follow your existing Codex configuration and chosen provider, keeping data flows clear and under your control.

## Features

- Select an existing project, use no-project mode, create a Git project or clone a repository; continue conversations, steer running tasks, interrupt, and release for handoff.
- Group conversations by their project directory; automatically register native projects and fill missing historical affiliations after upgrades.
- Live incremental synchronization, paginated history, on-demand command output, safe Markdown, and original-text copying.
- Resizable, remembered three-pane layout; text, Markdown, and image previews, unified/split diffs, read-only Git history, and JUnit reports.
- Native model, reasoning, and approval choices; rename, favorite, hide from Web, and clear Web metadata.
- Private file/image attachments, Web Push, and a PWA that caches only the static shell.
- Account limits, automatic reset times, and reset credits in the top bar; using a credit requires confirmation, and interrupted operations retain their identity for verification.

- Settings categories cover General, Configuration, Personalization, Usage, Installed Plugins, and Codex Web. Native defaults, speed, permissions, search, and memory use controlled reads/writes; personal/project instructions include diffs, version checks, and unsaved-change protection.
- Branch a completed answer into a new chat and inspect its supplied memory citations. Installed plugins are read-only native status; enabled does not establish connection or current-session tool availability.
- Persist browser send shortcuts and session time sorting; improved historical message times, file back/forward navigation, login renewal, and connection recovery.
- The interface supports Simplified Chinese and English and follows the browser by default. Change it on the sign-in page or under Settings → Codex Web → Browser preferences. The choice is saved in this browser and synchronized across tabs; switching preserves drafts, approval answers, and loaded history. Model replies and file contents retain their original text. If browser storage is blocked, the choice applies to the current tab with an option to retry saving.

## Screenshots

All screenshots use demo data.

**Desktop**

![Codex Web desktop in English: project list, conversation, and file preview](docs/assets/screenshots/desktop-en.png)

**Mobile**

![Codex Web mobile in English: conversation history and message composer](docs/assets/screenshots/mobile-en.png)

## Platforms and prerequisites

| Host platform | Scope |
| --- | --- |
| Windows | Source execution, Windows x64 portable packages, and current-user logon startup; compatible with built-in PowerShell 5.1 |
| Linux | An x64 glibc portable package is available; source execution, live tasks, and sandbox boundaries have been verified as a non-root user on WSL2 Ubuntu 22.04; no claim covers all distributions |
| macOS | Not adapted or verified in this round |

Running from source requires Node **>=24.20.0**, npm, the official standalone Codex CLI **>=0.160.1**, and Git for project/Git features. `.node-version` declares the baseline; it does not switch Node automatically. Install and sign in using the [official Codex instructions](https://learn.chatgpt.com/docs/codex/cli). Linux/WSL must use the Linux CLI and its own environment's login. Do not rely on binaries inside the VS Code extension's private directory.

**Upgrading from portable 0.1.10 to 0.1.11 requires the full package for your platform.** The runtime dependencies have changed. Stop the old instance, back up `.local/web`, and restore it in the new installation before starting it. Keep the external project directory in place. [Portable upgrade guide](docs/guides/portable.md#数据与升级)

## Run from source

Create the default work root `~/work` (`%USERPROFILE%\work` on Windows), or set `WORK_ROOT` to an existing directory; the service does not create it automatically. Then run in the project directory:

```sh
npm ci
npm run build
npm run auth:setup
npm start
```

Skip setup if a password already exists. Set a 12–256-character password in your local interactive terminal. The default URL is `http://localhost:3000`; the service listens only on `127.0.0.1`. `npm run dev` starts only the frontend development server; use build + start for the complete service. See the [deployment guide](docs/guides/deployment.md) for remote access, configuration, and upgrades.

The default work root is the current user's `~/work` (`%USERPROFILE%\work` on Windows); only immediate project directories are discovered. `.local/web/config.json` configures `origin`, `port`, `workRoot`, and `codexBin`. The corresponding `WEB_ORIGIN`, `PORT`, `WORK_ROOT`, and `CODEX_BIN` environment variables take precedence; `WEB_DATA_DIR` changes the data directory. Windows defaults to the official standalone CLI installation location; Linux defaults to `codex` on PATH.

`allowProjectDirectoryLinks` defaults to `false`. To read external directories reached through directory junctions or directory symlinks inside a project, add `"allowProjectDirectoryLinks": true` to the service configuration and restart the service. File browsing, text reads, and image previews share this switch without machine-specific path mappings. Enabling it trusts the project's directory links and their targets; sensitive-file, traversal, size, and image-pixel restrictions remain. Direct external absolute paths and Git writes are not enabled. The previous `projectImageMounts` mapping has been removed; replace it with this switch. See [directory-link rules](docs/design/project-directory-links.md).

Deployment scripts are organized into [`scripts/windows/` and `scripts/linux/`](scripts/README.md). After building and setting a password, Linux users can run `bash scripts/linux/start-server.sh` in the foreground, or install a user systemd service with `bash scripts/linux/install-startup.sh --start`. See the deployment guide for stopping, logs, and Tailscale configuration.

On Windows, double-click `scripts/windows/start-server.cmd` to start a source deployment in the background. Logs are written to `.local/web/server.log`; closing the launcher window does not stop the service. Double-click `stop-server.cmd` to stop it. CMD launchers prefer an existing PowerShell 7 installation and otherwise use built-in Windows PowerShell 5.1; no extra PowerShell installation is required. Matching CMD launchers also configure startup and network access.

In **Git History**, select **Uncommitted Changes** above the commits to see staged, unstaged, and untracked files for the selected repository. Select a filename to read its diff. The **Open in Files** icon opens the current working copy at its current path, including renamed files. Use the pencil beside **Open in Files** to edit the current working copy in full screen. **Done** returns you to the same Git list. Deleted files retain their Git diff.

In **Files**, select a filename to preview it or use the pencil to open the full-screen editor. The editor centers the text on the window up to 1280 px wide. When the tree and text share a narrower window, the text column narrows equally on both sides. Drag the right edge of the project tree to resize it. Its width is restored after a reload. Switching files prompts you about unsaved edits. The toolbar shows shortcuts for undo, redo, find and replace, save, and finish. **New** creates a file or folder. The row menu can rename an entry or delete a file or an empty folder after confirmation. The projectless workspace overview is read-only. When a file changes on disk, the editor keeps the draft for copying or reloading.

**Files** and **Git History** preview PNG, JPEG, WebP, GIF, AVIF, and SVG. Image diffs use the worktree, index, or commit as appropriate. SVG is rasterized and animations show their first frame. Image limits are 20 MiB and 40 megapixels, with a preview long edge of up to 2048 pixels. Files also lists files excluded by `.gitignore` within the project’s access rules.

The repository selector applies to commits and uncommitted changes, including those in submodules and nested repositories. Branch filters apply to commit history. **Refresh** reads local data. Use **Fetch remote updates** to refresh the selected repository’s remote-tracking branches. Concurrent fetch requests for that repository share a result for 10 seconds. Time limits are 30 seconds per remote and 60 seconds overall. [Workspace design](docs/design/workspace-panels.md)

Markdown documents support repository-local images and restricted `<img>` tags. Prefer `（本地审查截图不随公开版本提供。）`; integer dimensions are available when needed. Paths resolve relative to the document, with `/` referring to the project root, through the authenticated image preview endpoint. External images, scripts, event attributes, and arbitrary styles are not loaded or executed. Keep GitHub-compatible relative paths in document source, without local machine paths, private domains, or Web API addresses. See the [Markdown compatibility and safety rules](docs/design/markdown.md#仓内图片与-github-兼容2026-09-26).

## Local and cross-device access

Recommended daily setup: **run Codex Web in the background on a Windows development machine, then continue tasks from your phone over private Tailscale HTTPS**. Code, execution, and Codex credentials stay on the host; the phone needs only Tailscale and a browser. Run the following commands in PowerShell from the project or portable package root.

### 1. Get local access working first

Use the source setup above or extract a portable package and run `Start.cmd`. Complete native Codex login, work-root setup, and Web password setup. Confirm that you can sign in and finish a task at `http://localhost:3000` (use your actual port if different). Choose background mode for portable packages; source deployments use `scripts/windows/start-server.cmd`.

### 2. Give your phone a private HTTPS address

First-run portable setup offers optional Tailscale integration: host client detection, consented installation, sign-in guidance, a private HTTPS mapping, and Web origin configuration. For an existing installation, finish tasks, stop Web, then run `Start.cmd --configure-tailscale` or `bash Start.sh --configure-tailscale`. Source deployments use `npm run tailscale:setup`. See the [portable guide](docs/guides/portable.md#tailscale-私有-https) for details.

Your phone still needs [Tailscale](https://tailscale.com/download) and access to the same tailnet. Open the printed `https://device.tailnet-name.ts.net` address and sign in with your **Web password**; localhost and HTTPS require separate browser logins. Use “Add to Home Screen” if desired. Restart Web after configuring an existing installation; first-run setup continues to startup.

[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) provides a persistent HTTPS endpoint for authorized tailnet devices. Web keeps listening on `127.0.0.1`; do not forward its application ports to the public internet or enable Funnel. Serve provides HTTPS; the underlying peer-to-peer connection depends on network conditions.

### 3. Improve direct connections: home broadband in China

Tailscale attempts direct connections and falls back to encrypted relays. A working page does not establish a direct connection. Test from mobile data or another external network:

```sh
tailscale netcheck
tailscale ping PEER_TAILSCALE_IP_OR_NAME
tailscale status
```

`netcheck` describes local UDP/NAT conditions. `ping` and `status` identify this pair's actual direct or relay path; initial probes may use a relay before becoming direct. [Connection types](https://tailscale.com/kb/1257/connection-types)

For a home connection with an ONT in router mode followed by your own router, consider **bridging the ONT and running PPPoE on your router**, subject to ISP support. Obtain the broadband credentials and preserve IPTV/telephone settings first. Some ONTs need super-administrator access; ask your ISP to bridge it or provide legitimate access. This removes a local NAT layer but does not guarantee a public address.

1. Check the router's WAN address. RFC1918 private ranges or `100.64.0.0/10` indicate upstream NAT. Bridging cannot remove ISP CGNAT; ask about public IPv4, or check IPv6 firewall access when both peers have usable public IPv6. [NAT traversal](https://tailscale.com/blog/how-nat-traversal-works)
2. Reserve the host's LAN IP. If connections still relay, forward **UDP 41641 to that host's UDP 41641** and permit that Tailscale port in the host firewall. Verify its actual listening port first. IPv6 normally needs firewall permission rather than IPv4 NAT forwarding. [Port requirements](https://tailscale.com/docs/reference/faq/firewall-ports)
3. **Do not forward Web's TCP 3000, private HTTPS TCP 443, or use DMZ.** The installer does not change routers, firewalls, or Tailscale UDP ports. Retest from outside; the peer's network can still prevent direct connections. [Firewall considerations](https://tailscale.com/kb/1181/firewalls)

### 4. Start at logon and hand off tasks

```powershell
.\scripts\windows\install-startup.cmd
```

This starts Web **when the current Windows user logs in**, not before login as a system service. The startup entry uses the Codex Web name and icon; remove it with `uninstall-startup.cmd`. Keep the host powered on, connected, and awake, with Tailscale and any required proxy running. Disconnecting the phone does not itself stop a task; reconnect to check progress. You cannot send messages offline.

When CLI, VS Code, Codex App, and Web share the same host user's native sessions, release a conversation in the previous client before handing it off. Keep one writer per conversation. The phone needs neither Codex installed nor a copy of the host's credentials.

### 5. If outbound access needs a proxy: use it for HTTP and WebSocket

**Tailscale connects the phone to the host; the outbound proxy connects Codex on the host to the model service.** These are separate connections. Skip this section if direct model access already works.

For v2rayN or a similar Windows proxy, enable its system-proxy setting and confirm that Windows points to the actual listener, for example `127.0.0.1:10808` (an example only; use your own port). Running the proxy application alone does not configure the system proxy.

Back up the native Codex user config at `%USERPROFILE%\.codex\config.toml`, then add this setting to the existing `[features]` section. Create the section only if absent; **do not replace the whole file or duplicate the section**:

```toml
[features]
respect_system_proxy = true
```

This is native Codex configuration, not Web's `config.json`. Standalone CLI, the VS Code extension, and Codex App can share it under the same Windows user and `CODEX_HOME`. Custom `CODEX_HOME` values, other OS users, and WSL require checking their own configurations. Check that the CLI you use supports and reads the option:

```powershell
codex features list | Select-String respect_system_proxy
```

Expect `true`; use the standalone CLI's actual path if it is not on PATH. Once active tasks finish, restart Web and the native processes for any affected VS Code / Codex App instances, then verify with a short message. The launcher's `-NoProfile` skips the PowerShell profile, not Codex's system-proxy lookup. This setup needs no profile-based proxy variables or changes to Codex filesystem permissions or login mode.

CLI **0.156.1** still marks this feature `under development`. That version and the native **0.155.0-alpha.16.3 / 0.155.0-alpha.16.4** executables bundled with VS Code / Codex App were verified to establish WebSocket connections and receive model responses through the system proxy. This does not establish support for every version or platform; recheck after upgrades. See [Codex 0.156.1 proxy selection](https://github.com/openai/codex/blob/rust-v0.156.1/codex-rs/http-client/src/outbound_proxy.rs). If it regresses, undo only the added setting and restart affected clients, preserving other configuration and credentials.

### 6. Identify which connection failed

| Symptom | Check first |
| --- | --- |
| Local Web access also fails | Service status and port: portable `Status.cmd`, source `scripts/windows/status-server.cmd` |
| Local access works, phone access fails | Tailscale on both devices, access policy, host sleep, and the HTTPS address / target port in `tailscale serve status` |
| Web works, but Codex repeats `Reconnecting… 5/5` | Model connection details, proxy availability, and effective native config; existing `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` may also affect routing |
| Model requests return `401 Unauthorized` | Native account and provider / API key configuration; this is not a normal WebSocket fallback notice and the proxy flag does not fix it |

Exhausted WebSocket retries can fall back to HTTP streaming, explaining a long wait followed by a successful response. This is only one possible cause; `5/5` alone does not diagnose a proxy problem. Local use needs no Tailscale. See the [deployment guide](docs/guides/deployment.md#网络访问方式) for Linux, other networking options, and further troubleshooting.

## Portable packages

Download the appropriate package from [GitHub Releases](https://github.com/sxcooler/codex_web/releases) and fully extract it into a writable directory:

| Package | Start |
| --- | --- |
| `codex-web-VERSION-win-x64.zip` | Double-click `Start.cmd` |
| `codex-web-VERSION-linux-x64.tar.gz` | Run `tar -xzf PACKAGE.tar.gz`, enter the extracted directory, then run `bash Start.sh` |
| `codex-web-VERSION-source.zip` | Platform-independent clean source; follow the source setup above |

Portable packages include Node and platform-specific production dependencies; Node/npm installation is unnecessary. Git and Codex CLI are separate prerequisites. First-run setup asks for the work root, local port, optional domain, CLI, optional Tailscale access, and password. Since 0.1.4, the `allowedOrigins` array in config.json accepts additional full site addresses, allowing localhost and HTTPS domains to work together with separate browser logins. Ordinary custom-domain DNS and proxy setup remain separate; the installer can configure private Tailscale HTTPS. If Codex is missing, install manually using the official page or explicitly consent to running the official installer for your platform. Account sign-in remains separate. The first interactive run also asks whether future launches should run in the background. Once ready, the launcher can close; use `Stop.cmd` / `bash Stop.sh` to stop and `Status.cmd` / `bash Status.sh` to inspect the instance. Override with `--foreground` / `--background`, change the saved preference with `--configure-startup`, configure private access separately with `--configure-tailscale`, or suppress the browser with `--no-browser`. Background mode does not enable logon startup.

For Windows source deployments, use `scripts/windows/start-server.cmd`. Optional `scripts/windows/install-startup.cmd` uses the current user’s logon startup entry, without Task Scheduler, administrator privileges, or PowerShell 7. Remove it with `uninstall-startup.cmd`. Linux logon startup continues to use user-level systemd.

The Linux package targets x64 glibc systems, with WSL2 Ubuntu 22.04 as the verification environment. ARM64, Alpine/musl, and macOS packages are not provided. Do not copy `node_modules` between platforms. Build natively with `npm ci` followed by `npm run package:portable`; artifacts are written to `releases/`. See the [portable package guide](docs/guides/portable.md) for configuration, upgrades, build prerequisites, and verification.

## Usage and boundaries

Conversation menus support native archiving; switch the sidebar to Archived to restore a thread. Hide from Web only changes Web preferences. User message blocks align right, with available native turn start/completion times beside role names. Missing timestamps and individual steering-message times are not inferred. Long filenames, commit entries, source and diffs scroll horizontally within their panels; Markdown prose still wraps.

Viewing, refreshing, returning to the foreground, and leaving a read-only view do not change native ownership. Foreground recovery verifies status first. Explicit sending or Continue conversation checks writer identity and permissions; conflicts leave history readable. Only conversations explicitly operated on by this page request release on navigation, deferred until completion for running tasks. Returning to read-only history does not cancel that release. Recent dialogue ordering uses the native dialogue clock, so viewing and settings changes do not move completed conversations first. Manual “Release and close” leaves the page only after release is confirmed. Use one writer per Thread at a time. VS Code may retain ownership after a response completes; close the corresponding project window before returning to Web. The app does not forcibly take ownership. An empty Thread may not persist before its first message; releasing or restarting can lose the empty Thread while retaining project files.

A timeout or lost connection can leave a submission's outcome unknown. Check native history before explicitly retrying; refreshing never resends a task. Drafts survive within the current page lifecycle, but a full reload does not guarantee retention. Project context does not replace native Codex permissions. Web file and Git APIs remain restricted to validated project boundaries; there is no arbitrary shell/RPC REST endpoint. See the [session guide](docs/guides/sessions.md).

Web Push requires HTTPS, browser support, and explicit user permission. Physical-phone background delivery and real VS Code handoff for phase-two features still have verification gaps. The PWA does not cache APIs, conversations, or credentials; tasks cannot be submitted offline.

See the [0.1.11 release record](docs/superpowers/reports/2026-11-29-release-0111.md) for the changes, supported packages and verification results.

## Documentation and verification

Detailed documentation is currently in Chinese:

[Documentation index](docs/README.md) · [Architecture](docs/design/architecture.md) · [Latest Linux verification](docs/verification/2026-09-13-linux.md) · [Phase-two verification](docs/verification/2026-09-11-phase2.md) · [Historical MVP verification](docs/verification/2026-09-09-mvp.md)

```sh
npm test
npm run build
npm run protocol:generate
npm run probe -- doctor
```

After upgrading the CLI, regenerate the protocol, review differences, and verify compatibility. Generated files live in the ignored `.local/` directory. `probe -- read` only reads an existing test Thread. start/verify/reverse/interrupt/approval consume the existing account's usage and leave native history. verify refuses to resend after an attempt; do not delete attempt records to bypass that protection. Historical records retain their dates and versions and do not prove deployment on your machine. Updating source does not update an already-running service.

## Public releases

Public examples use generalized usernames, paths, and conversation IDs. Source archives **exclude `.git` and local runtime data**. Before pushing a repository, also review the Git history being published; deleting a current file does not remove its history. Do not upload `.local/`, native Codex data, credentials, attachments, databases, logs, unredacted screenshots, or test artifacts. Reviewed, redacted showcase images in `docs/assets/screenshots/` may be published with the documentation. See the [publishing guide](docs/guides/publishing.md) for the reviewed scope and its limits.
