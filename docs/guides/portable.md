# Windows / Linux x64 便携包

便携包自带固定版本的 Node 和生产依赖，使用者无需安装 Node、npm 或 PowerShell 7。Windows 使用 ZIP / `Start.cmd`，Linux x64 glibc 使用 tar.gz / `bash Start.sh`。Linux 需要 Bash；辅助安装 CLI 时需要 curl，无桌面环境可加 `--no-browser`。暂不支持 ARM64、Alpine/musl 和 macOS。

仅使用 Antigravity 时，安装并登录 agy，将其可执行目录加入 PATH，在首次配置中回车跳过 Codex。Web 支持零 Agent 启动，登录后可查看各来源可用性。若使用 Codex 功能，独立 CLI 需 >=0.160.1。

## 使用

1. 将整个包解压到可写目录，例如 Windows 的 `D:\Apps\CodexWeb` 或 Linux 的 `~/apps/codex-web`。Linux 使用 `tar -xzf 包名.tar.gz` 保留执行权限；不要直接在压缩包内运行。
2. 项目需要 Git 时另行安装 Git；Codex CLI 可预先安装，也可在启动菜单选择安装方式。
3. Windows 双击 `Start.cmd`，Linux 在解压目录运行 `bash Start.sh`。首次填写工作目录、本地端口和可选域名，再核对独立 CLI，可选择接入 Tailscale，随后设置 12–256 位 Web 管理员密码（输入不显示）。普通域名回车跳过，裸域名默认 HTTPS，加入访问白名单但仍需自行配置 DNS、证书或代理；Tailscale 私有 HTTPS 则由可选接入流程处理。缺少独立 CLI 时按下节处理；账户登录按官方流程单独完成。
4. 首次交互运行询问“以后启动后是否自动转入后台”，默认选择是，并保存到配置的 `background` 字段。旧配置在下一次交互启动补问；非交互启动且没有偏好时保持前台，不自动写入选择。
5. 服务就绪后显示地址并尝试打开默认浏览器。后台启动窗口可以关闭；用 `Stop.cmd` / `bash Stop.sh` 停止，`Status.cmd` / `bash Status.sh` 查看状态。前台运行保持终端打开，按 `Ctrl+C` 停止。

`--configure-codex` 在交互终端配置可选 Codex CLI。`--foreground`、`--background` 只覆盖本次启动；`--configure-startup` 在交互终端修改默认偏好；`--configure-tailscale` 在交互终端单独配置私网入口，完成后退出，不启动服务；`--no-browser` 禁止自动打开浏览器。重复启动会复用本包已管理的实例，其他程序占用端口则失败，不终止该程序。后台模式不安装自启。Windows 可另行运行包内 `scripts/windows/install-startup.cmd` / `uninstall-startup.cmd` 安装或移除登录自启；Linux 可使用包内用户级 systemd 入口。包移动后须重新安装自启。

启动、停止和状态共用本地管理连接验证实例身份，不根据裸 PID 杀进程；启动失败保留错误提示。Windows 日志位于 `.local/web/server.log`，运行时按约 1 MiB 轮转；Linux 后台输出到 `server.log` / `server-error.log`，启动时轮转，长时间运行需关注磁盘空间。其他入口手动运行的旧实例须在原终端停止后，才能改用这些入口。

默认仅监听本机 `127.0.0.1`。端口被占用时提示退出，不停止其他程序。修改端口时同步修改 `origin`；远程 HTTPS 与完整配置见 [部署指南](deployment.md)。

配置保存在 `.local/web/config.json`。更换电脑后，请检查其中工作目录和 Codex 路径。便携包不包含 Codex、任何账户或登录信息。

### 同时使用 localhost 和域名

0.1.4 起支持额外访问地址。已有配置可保留其他字段，按下面例子修改后用 Stop / Start 重启：

```json
"origin": "http://localhost:3000",
"allowedOrigins": ["https://device.example.ts.net"]
```

这是配置片段，不要替换整个配置文件。`origin` 是默认打开地址，`allowedOrigins` 是额外完整站点地址数组，可填写多个；不支持通配符、路径、查询或账户密码。两个不同主机地址各自登录，共用同一服务和工作目录。旧配置未设置数组时仍只允许原地址，不自动开放 localhost。代理转发目标仍为 `http://127.0.0.1:本地端口`，保留原始 Host；无需把本地端口改成 443。域名、HTTPS 和网络连通需单独配置。

## Tailscale 私有 HTTPS

首次交互配置询问是否接入 Tailscale，默认不启用；跳过或接入失败仍可本机启动，不反复弹出。已有安装先结束任务，用 Stop 入口停止服务，再运行 `Start.cmd --configure-tailscale` / `bash Start.sh --configure-tailscale`。此命令只配置网络，完成后需自行 Start；已有受管实例运行时拒绝修改，不自动停止或重启。

源码部署可运行 `npm run tailscale:setup`，按已有配置端口设置；显式覆盖示例：`npm run tailscale:setup -- --port 3412`。旧入口 `scripts/windows/configure-serve.cmd -Port 3412` 与 `bash scripts/linux/configure-serve.sh 3412` 共用同一实现，默认只使用已安装、已登录的客户端；分别加 `-Interactive` / `--interactive` 可进入安装和登录引导。修改已有部署前先停止 Web，配置完成后手动启动。

- 缺少客户端时显示[官方下载页](https://tailscale.com/download)，手动安装后输入 `retry` 重测；仅输入 `install` 才辅助安装。Windows 调用 winget 的精确 `Tailscale.Tailscale` 包，没有 winget 时手动安装；Linux 下载运行[官方安装脚本](https://tailscale.com/docs/install/linux)。这是系统级第三方客户端安装，可能需要管理员或 sudo 权限；失败可重试或取消，不伪报成功。
- 安装不等于登录。未登录或已停止时手动处理后输入 `retry`，或输入 `up` 同意执行 `tailscale up`，按客户端提示认证。Linux 需要相应权限，失败可在独立终端使用 `sudo tailscale up`，或由管理员授权 operator；脚本不保存 auth key，不切账号、不重置已有偏好。
- 读取实际 MagicDNS 主机名，建立持久私有 HTTPS → `http://127.0.0.1:本地端口`，复读映射确认成功后再更新 Web 配置；保留原字段、额外域名和 localhost。完全相同的已有私有映射可复用；其他映射、Funnel 或不能确认的结构拒绝修改，不全局 reset。
- 首次启用 HTTPS 可能需在 Tailscale 管理页确认域名/证书设置；按提示完成后重试。映射已建而 Web 配置落盘失败时，修复权限并重跑同一端口；不会清除其他映射。非交互模式不自动安装或登录。

手机仍需自行安装 Tailscale，加入同一 tailnet，并满足访问策略。配置成功后使用输出的私有 HTTPS 地址和 Web 密码。脚本不修改光猫、路由器、防火墙、UDP 端口或模型出站代理。连接较慢时可查看[家庭宽带直连建议](deployment.md#家庭宽带直连建议)。

## 缺少 Codex CLI

启动时检查已配置路径、官方默认安装位置和 PATH 中的独立 CLI，并验证稳定版本 >=0.160.1；可用时直接继续，不重复安装或自动升级。已保存路径失效时仍可启动 Web，保留原路径。需要修复时用 `--configure-codex` 重新选择。

```text
未找到 Codex CLI，请选择：
1. 打开官方安装页面，手动安装
2. 同意下载并运行 Codex 官方安装脚本
3. 指定已安装的 Codex 可执行文件
4. 跳过 Codex，继续使用 Web（默认）
0. 退出
```

- **手动安装**：显示 [官方安装页面](https://learn.chatgpt.com/docs/codex/cli)，并尝试用默认浏览器打开；失败时复制页面链接。安装后可重新检测、指定路径或退出。
- **辅助安装**：选择 2 即同意本次联网下载并运行 Windows 的 `https://chatgpt.com/codex/install.ps1` 或 Linux 的 `https://chatgpt.com/codex/install.sh`。官方安装器在当前用户下安装，可能更新用户 PATH；不提权、不永久改变执行策略。Linux 默认检测 `~/.local/bin/codex`，不使用 Windows 的 `.exe`。回车、无效输入和非交互启动都不会触发安装。
- **安装结果**：成功后从官方位置重新发现并执行 `--version`，父进程 PATH 尚未刷新也可继续。取消、下载失败、非零退出或检测失败保留已输入信息并返回选择，不保存成功状态。新 CLI 验证成功才更新已保存配置。

CLI 安装与账户登录分开；安装成功不表示已登录，按官方登录提示完成，不向 Web 提交账户凭据。脚本来源与测试范围见 [本轮方案](../design/linux-support-and-docs.md#34-便携包启动时安装-codex-cli补充需求) 和 [验收记录](../verification/2026-09-13-linux.md)。

## 数据与升级

完整数据备份与迁移见 [部署指南](deployment.md#备份升级与回滚)。分享给别人时发送原始发布压缩包，**不要重新压缩已经使用过的目录**。

### 从 0.1.11 升级到 0.2.0

**请使用完整包迁移。** 0.2.0 的运行依赖和目录结构均有变更，不能通过替换更新器或覆盖解压增量包升级 0.1.11。Windows x64 下载 `codex-web-0.2.0-win-x64.zip`，Linux x64 glibc 下载 `codex-web-0.2.0-linux-x64.tar.gz`，用同一发布页的 `SHA256SUMS.txt` 核对文件。

1. 等待活动任务结束，停止旧实例，用 `Status.cmd` 或 `bash Status.sh` 确认已停止。若旧版提示有中断的更新，先按该版本的恢复流程处理。
2. 完整备份旧安装的 `.local/web`，包括配置、认证、数据库及附件。将新版完整包解压到空目录，把备份复制到新安装的 `.local/web`，保留原权限。外部项目和 Codex CLI 可以继续使用原位置。
3. 从新版目录启动，使用原密码登录，检查项目与附件。若使用自启动且安装目录发生变化，更新启动项路径。保留旧安装和停止时的备份，直到核验完成。

### 同平台增量更新与历史版本

**0.1.8 增量包仅用于运行环境指纹相同、安装文件校验通过的同平台官方便携安装。0.1.8 沿用 0.1.7 的运行依赖、固定 Node 24.20.0 和运行环境指纹算法；本轮验证对象为官方 0.1.7 完整包自身更新器。发布结果与证据范围见 [0.1.8 发布验收](../verification/2026-10-14-release-018.md) 和版本发布页。更早版本本轮未验证直接升级；开发源码目录、跨平台和修改过运行依赖的安装，请使用 0.1.8 完整包迁移。**

新发布流程额外生成 `codex-web-版本-win-x64-update.zip` / `codex-web-版本-linux-x64-update.zip` 应用更新包。它们不包含 Node、node_modules 和用户数据；下载对应平台的更新包及发布页 SHA256 后，在安装目录运行：

应用更新需要安装目录所在文件系统支持硬链接（如 Windows NTFS、Linux ext4），用于原子创建更新锁。FAT32/exFAT 等不支持时会在修改应用前拒绝，请使用完整包迁移；完整包的启动不受此限制。

```powershell
.\Update.cmd C:\Downloads\codex-web-版本-win-x64-update.zip 发布页中的64位SHA256
```

```sh
bash Update.sh /path/to/codex-web-版本-linux-x64-update.zip 发布页中的64位SHA256
```

运行环境不兼容或安装文件被修改时拒绝更新，改用完整包迁移。更新前结束活动任务与待处理交互。更新器核实当前实例并确认原 Web 进程退出后，替换应用文件、清除旧版已淘汰文件并验证启动，保留更新前的运行或停止状态。用户配置和外部项目留在原处，自启动仍指向原安装目录。应用文件备份保存在 `.local/updates/backup-*`，用户数据应另行备份。

首次升级到支持停机身份核验的版本时，旧安装里的 Update 入口仍会执行旧更新器。要在这一次升级也使用新的核验流程，先核对新版应用更新 ZIP 的 SHA-256，将它解压到安装目录以外。用旧安装的 `runtime/node.exe`（Linux 为 `runtime/node`）运行解压后的 `scripts/update-portable.ts 更新ZIP SHA256 --root 旧安装目录`。若旧安装已有中断更新，应先完成那次恢复，其保存的恢复程序沿用创建它的版本。

中断后再次启动会提示恢复，执行 `Update.cmd --recover` / `bash Update.sh --recover`。恢复会保留备份；不要手动删除 `pending.json` 或更新锁来跳过恢复。启动失败会尝试恢复旧应用；恢复失败保留记录并报错，不谎报成功。数据格式迁移不兼容的版本应使用完整包和单独备份方案。

若中断同时损坏了 Update 入口或应用脚本，在安装目录执行 `runtime\node.exe .local\updates\recover.mjs`（Windows）或 `runtime/node .local/updates/recover.mjs`（Linux）。该入口和它引用的恢复代码在修改应用前保存在保留区，不依赖正在被替换的脚本。最终更新记录写入失败时也会保留 pending；先执行恢复，再启动服务。

0.1.5 没有 Update 入口：先将应用更新 ZIP 解压到安装目录以外的新目录，用旧包的 `runtime/node.exe`（Linux 为 `runtime/node`）运行其中 `scripts/update-portable.ts 更新ZIP SHA256 --root 旧安装目录`。旧服务不支持安全更新准备接口，需要先确认无活动任务并通过旧 Stop 入口停止。指纹相同时无需重新下载运行环境。不要将更新 ZIP 直接覆盖解压到安装目录。

0.1.9 继续固定 Node 24.20.0、Codex CLI 最低稳定版本 0.160.1，运行依赖锁定内容不变。应用更新仍要求同平台运行环境指纹及安装文件校验一致；官方 0.1.8 到 0.1.9 的实际升级结果见 [发布验收](../verification/2026-10-23-release-019.md) 和发布页。更早版本不在本轮直接升级验收范围。

0.1.10 继续固定 Node 24.20.0、Codex CLI 最低稳定版本 0.160.1，运行依赖锁定内容不变；官方 0.1.9 升级结果见 [发布验收](../verification/2026-11-02-release-0110.md) 和发布页。应用更新仍需同平台运行环境指纹及文件校验一致。

#### 从 0.1.10 升级到 0.1.11

0.1.11 更换了编辑器和附件处理依赖。需要安装这个历史版本时，请下载 0.1.11 完整包并核对该版本的校验清单，按[完整包迁移步骤](#从-0111-升级到-020)备份并恢复 `.local/web`。

### 仅在运行环境指纹相同时从旧布局升级

本节不适用于从官方 0.1.11 升级到 0.2.0。

旧安装的 `Update` 入口会在解包时拒绝 `src/adapters/` 等工作台目录。运行环境指纹一致时，先用同一发布页的 `SHA256SUMS.txt` 核对对应平台的新版应用更新 ZIP，再将它解压到旧安装外的临时目录。将下列命令中的 SHA256 占位符换成发布页给出的 64 位值。`--root` 指向旧安装，`scripts/update-portable.ts` 来自刚核对过的 ZIP。

```powershell
& 'C:\Codex Web\runtime\node.exe' 'C:\Temp\新版更新包\scripts\update-portable.ts' 'C:\Downloads\新版-update.zip' 'SHA256' --root 'C:\Codex Web'
```

```sh
'/opt/Codex Web/runtime/node' '/tmp/新版更新包/scripts/update-portable.ts' '/tmp/新版-update.zip' 'SHA256' --root '/opt/Codex Web'
```

如果旧安装已有中断更新，先使用该安装保留的恢复入口。若运行环境指纹不匹配，按本节前面的完整包流程迁移。

## 构建

从独立公开克隆的同一已审阅提交，在对应平台原生构建。共同需要 Node >=24.20.0、npm、Git 和 tar。Windows 还需要 PowerShell 7，Linux x64 glibc 还需要 Bash、curl、xz 和 Python 3。在普通用户下运行：

```powershell
npm ci
npm run package:portable
```

本地公开 `origin` 跟踪引用已包含该提交时，沿用上述命令。发布前构建尚未进入公开引用的候选，先审阅并冻结提交，再传入它的完整 Git SHA。参数必须与当前 `HEAD` 一致，可与 `--node-binary` 一起使用。脚本读取本地 Git 记录校验提交。

```text
npm run package:portable -- --public-commit 完整的已审阅GitSHA
```

脚本校验固定 Node 二进制的 SHA-256（Linux 下载包也先核对官方 SHA-256），构建前端，安装当前平台的生产依赖，并检查后端加载和 sharp 原生图片处理。写入 `releases/` 前，重新打开完整包、更新 ZIP 和源码 ZIP，逐项核对文件路径、字节数和 SHA-256。便携清单记录冻结提交号、平台和运行环境指纹。构建要求工作树干净，同版本再次构建会替换同名产物。已下载对应版本的 Node 时，可使用：

```powershell
npm run package:portable -- --node-binary C:\path\to\node.exe
```

提供的二进制仍必须通过固定校验。构建需要访问 Node 官方下载站、其官方 GitHub 源码和 npm registry；已缓存的内容可复用。

Linux 同样可传 `--node-binary /path/to/node`。Linux tar.gz 保留启动脚本和 Node 执行权限；源码 ZIP 通用于两个平台，但需在目标平台重新 `npm ci`。

源码 ZIP 的清单和字节来自冻结提交的 `git archive`，遵循已提交的 `.gitattributes` 导出规则。冻结导出中的本地运行数据、密钥和缓存会使构建失败。源码根目录保留 `LICENSE`、英文 `README.md` 和中文 `README_CN.md`。

完整包和更新 ZIP 随包提供双语 README、`docs/LICENSE`、`docs/guides/` 下的便携、部署与会话指南及 README 引用的四张脱敏截图。完整包另带 Node 许可和依赖声明。便携包沿用更新器接受的 `README_EN.md` 保存中文 README，首页仍为英文。已随包的链接指向本地文件，其余仓内文档链接固定到同一公开提交。

公开发布与内容复查见 [发布指南](publishing.md)。

## 验证发布包

核对完整包和同平台应用更新 ZIP 的发布 SHA-256 后，将完整包解压到尚无 `.local` 的全新测试目录。从打包时的 Git 提交运行以下命令，产物检查会在测试目录创建配置和测试数据。

```powershell
$env:PORTABLE_TEST_DIR = 'C:\temp\fresh-release'
$env:PORTABLE_TEST_CODEX = 'C:\path\to\codex.exe'
$env:PORTABLE_TEST_UPDATE = 'C:\temp\codex-web-版本-win-x64-update.zip'
npm run test:platform:portable
```

包目录、更新 ZIP 和所选 CLI 均使用绝对路径。默认按 Codex 场景读取 `PORTABLE_TEST_CODEX`。仅装 agy 时设置 `PORTABLE_TEST_AGENT=antigravity` 和 `PORTABLE_TEST_AGY`。零 Agent 场景设置 `PORTABLE_TEST_AGENT=none`，无需提供 CLI。专项检查对照当前 Git 提交验证清单，用包内 Node 和独立密码启动、登录、读写本地文件，再执行同版本在线更新，核对重启及配置和认证文件逐字节保留。模型、审批和续聊另走原生会话验收。普通 `npm test` 未设置 `PORTABLE_TEST_DIR` 时跳过产物用例。

Linux 上以同样方式设置路径并运行专项。

```sh
PORTABLE_TEST_DIR=/tmp/fresh-release PORTABLE_TEST_CODEX="$HOME/.local/bin/codex" \
  PORTABLE_TEST_UPDATE=/tmp/codex-web-版本-linux-x64-update.zip \
  npm run test:platform:portable
```

Linux 检查直接运行包内 `Start.sh`。可将解压目录命名为带空格的路径来覆盖该启动场景。检查结束时停止测试服务；重跑时重新解压到全新目录。
