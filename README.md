# Codex Web

[简体中文](README_CN.md) · [Downloads](https://github.com/sxcooler/codex_web/releases) · [User guide (中文)](docs/guides/sessions.md)

Run **Codex and Antigravity (agy)** on your development machine. Use a desktop or phone browser to follow projects, reply to conversations, and approve requests. You can use either CLI on its own or install both. Each keeps its own sign-in and native history.

## What’s new in 0.2.0

- **Workbench is the new home page.** Open a project to see its recent progress and tasks. Use cards to find requests waiting for approval or input, switch to the timeline to see what ran, and open a task to reply without leaving the board.
- **Switch agents in one conversation.** Ask Codex to diagnose a bug, then choose Antigravity from the model menu for a second opinion. The next agent receives relevant instructions and recent exchanges. Turn details show what was shared or omitted. Reattach any images the next agent needs to see.
- **Antigravity support.** Start a task with agy alone, choose reasoning effort per model, check usage, and pick one of four permission modes before sending.
- **Workspaces and Git.** Group related folders, then pick a primary folder and reference folders for a task. Review diffs, edit files, stage and commit changes, sync branches, and resolve conflicts alongside the conversation.

![Workbench cards showing approvals, requests for input, and running tasks across sample projects](docs/assets/screenshots/desktop-en.png)

**Antigravity conversation and permissions on mobile (demo data)**

![Usage and four agy permission modes on a phone](docs/assets/screenshots/mobile-en.png)

## Quick start

1. Install and sign in to the CLI you want to use on the host. Codex requires the standalone CLI **≥ 0.160.1**. Put `agy` on `PATH`. Model discovery requires **≥ 1.5.25** and permission switching requires **≥ 1.5.28**.
2. Download the full package from [Releases](https://github.com/sxcooler/codex_web/releases), verify its checksum, and extract it to a writable folder. Run `Start.cmd` on Windows x64 or `bash Start.sh` on Linux x64 (glibc). Choose your work folder and set a Web password. Skip Codex setup if you only use agy.
3. Open [localhost:3000](http://localhost:3000) and choose a model in **New task**. The server listens on loopback only. For phone access, [set up private HTTPS](docs/guides/deployment.md#网络访问方式).

**Upgrading from 0.1.11 requires the full package.** Stop the old instance, back up `.local/web`, and restore it in the new installation before starting. Runtime dependencies changed in 0.2.0, so the update ZIP cannot upgrade 0.1.11. [Migration guide](docs/guides/portable.md#数据与升级)

## Run from source

Use Node.js **≥ 24.20.0** and npm. Install Git for repository features. Create `~/work` (`%USERPROFILE%\work` on Windows) or set `WORK_ROOT` to an existing directory. Skip the third command if you already have a Web password.

```sh
npm ci
npm run build
npm run auth:setup
npm start
```

[Portable packages](docs/guides/portable.md) · [Deployment and backups](docs/guides/deployment.md) · [Documentation (中文)](docs/README.md) · [MIT license](LICENSE)
