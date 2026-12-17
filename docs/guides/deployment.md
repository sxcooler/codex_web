# 源码运行与私网部署

> 公开版本中的用户名、路径、项目名称和会话标识均为示例；历史验收结果仅适用于当时的测试环境。

使用普通宿主用户，在项目目录执行。需要 Node >=24.20.0、npm，以及项目功能所需的 Git。Codex CLI 使用该环境自己的登录与默认 CODEX_HOME，无需另设 API key；Linux/WSL 不复用 Windows 二进制、node_modules 或静默复制 Windows 凭据。

未安装 Agent 时也可以登录 Web、管理项目和文件。使用 Codex 需独立 CLI >=0.160.1。使用 Antigravity 时请把已登录的 agy 加入宿主 PATH。用量查询需 >=1.5.23，模型目录需 >=1.5.25，[会话权限切换](sessions.md#antigravity-的会话权限)需 >=1.5.28。

```sh
npm ci
npm run build
npm run auth:setup
npm start
```

已有密码配置时跳过 setup。密码仅在本机交互终端输入（12–256 字符），不要放进命令参数或聊天。默认浏览器地址为 `http://localhost:3000`，监听固定为 `127.0.0.1`。`npm run dev` 只启动前端开发服务器；完整功能使用 build + start。

## Windows 便携包

Windows x64 和 Linux x64 glibc 可使用各自自带 Node 的便携包；首次配置、CLI 手动/辅助安装和构建检查集中见 [便携包指南](portable.md)。包内生产依赖按平台安装，不能互换。

## 设置页重启

“重启Codex”重启 Web 管理的 Codex 后台进程并刷新模型列表，不升级 CLI。“重启 Web 服务”暂时断开所有设备；目前仅支持项目启动脚本管理的 Windows 服务，要求同一用户已登录桌面。

点击按钮后打开页内确认框，自动查询本机 Codex App Server 的全部已加载会话。存在运行任务、待审批、待输入，或活动状态无法核实时，不允许确认重启。历史会话无需删除，也无需逐个检查 Web 客户端。设置页和 agent 均使用 `scripts/windows/restart-server.ps1 -RequireIdle`，桌面预检通过后默认等待 5 秒，执行前会再次查询活动状态。直接调用脚本时，可用 `-DelaySeconds` 指定 5 至 3600 秒。页面提供“检查重启结果”，计划与结果记录位于 `.local/web/restart-latest.json` 及其指向的 `.result.json`、`.log`。

后台列表、历史与文件读取不阻碍显式重启，关闭时这些读取可能断开并由页面恢复。仍在提交任务或写入时应等待提交结束；任务启动、待审批／输入以及无法核实的状态继续受保护。详见[任务空闲重启规则](../design/2026-10-14-language-control-and-restart.md)。

## 配置与数据

`.local/web/config.json` 可设置 `origin`、`allowedOrigins`、`port`、`workRoot`、`codexBin`。`origin` 是默认打开地址，`allowedOrigins` 是额外完整 HTTP/HTTPS 站点地址数组（默认空）；两者合并为精确白名单。对应环境变量 `WEB_ORIGIN`、`PORT`、`WORK_ROOT`、`CODEX_BIN` 优先；`WEB_ORIGIN` 只覆盖默认地址，额外地址仍来自配置。`WEB_DATA_DIR` 可更换后端数据目录。便携入口使用包内配置并清除这四项开发环境覆盖。Windows/Linux 部署脚本固定使用项目的 `.local/web`，不要混用其他数据目录。部署入口按平台放在 `scripts/windows/` 与 `scripts/linux/`，见 [脚本索引](../../scripts/README.md)。

默认工作根目录是当前用户的 `~/work`（Windows 为 `%USERPROFILE%\work`），启动前须自行创建，或将 `WORK_ROOT` 设置为已有目录；服务不会自动创建它。只发现一级项目目录；无项目会话也在该根目录运行。现有原生 Thread 保留原 cwd，未关联项目时不提供 Git 操作。跨系统旧路径不会自动映射成可写项目。

默认不跟随指向项目外的目录联接或目录符号链接。确认信任项目和目标目录后，可以在配置中加入 `"allowProjectDirectoryLinks": true` 并重启服务，供文件浏览、文本读取和图片预览使用。旧配置 `projectImageMounts` 已移除。详见[目录联接规则](../design/project-directory-links.md)。

CLI 查找优先级为 `CODEX_BIN > config.codexBin > 平台默认值`；诊断/协议生成不额外加载 Web 配置，只接受 CODEX_BIN 或默认值。Windows 默认 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`，Linux 默认 PATH 中的 `codex`。显式路径无效时修复配置，不自动切换到其他 CLI。需要设置路径时：

```powershell
$env:CODEX_BIN = 'C:\path\to\codex.exe'
```

```sh
export CODEX_BIN="$HOME/.local/bin/codex"
```

Linux 中先核对 `command -v node`、`command -v codex` 和各自 `--version`；WSL 必须调用 Linux Codex，不能经互操作运行 codex.exe。使用 Linux 文件系统中的工作目录，安装本平台依赖。当前 WSL2 Ubuntu 22.04 的具体版本与已通过项目见 [本轮验证](../verification/2026-09-13-linux.md)；尚未记录的检查不视为通过。macOS 本轮未适配、未验证。

| 位置 | 用途 |
| --- | --- |
| `.local/web/auth.json` | 管理员密码散列，禁止公开 |
| `.local/web/*.sqlite*` | 登录会话与 Web 元数据，禁止公开 |
| `.local/web/config.json` | 本机入口配置 |
| `.local/web/server.log`、`.1` | Windows 启动日志，单文件约 1 MiB 轮转；Linux 前台输出到终端，自启服务使用 journal；手动后台日志为 server.log / server-error.log，启动时轮转 |
| `.local/web/lifecycle.jsonl`、`.1` | 默认开启的启动、退出、致命异常和本地控制拒绝记录 |
| `.local/web/crash-reports/report.*.json` | 默认开启的 Node 崩溃诊断报告；启动时保留最近 5 份，不公开 |
| `.local/web/service.env` | 可选 Linux systemd 环境文件，不公开 |
| 默认用户 CODEX_HOME | Codex 原生历史与登录，由官方 CLI 管理 |

`.node-version` 只声明 LTS 基线，不切换 PATH。Windows 部署脚本支持 PowerShell 7 和系统自带的 Windows PowerShell 5.1；CMD 入口自动选择已有版本，优先使用已有 `.local/node24/node.exe`，否则使用 PATH 的 `node.exe`；脚本不下载或替换系统 Node。该规则不适用于 Linux 源码命令，Linux 直接使用当前环境 Node。

## Antigravity 出站代理

Web 从自身的 `PATH` 查找 `agy`，Windows 上直接启动 `agy.exe`。正常会话、模型与档位查询、用量、插件和版本探测共用这套启动环境。CLI 继续使用宿主用户已有的登录。Windows 后台启动使用 `-NoProfile`，所以终端配置文件里的代理变量需要通过服务进程环境或代理文件传入。

如果 Antigravity 必须走现有代理，在 `.local/web/config.json` 中增加 `antigravityProxyFile`，值为代理文件的绝对路径，例如 `"antigravityProxyFile": "C:\\cli-config\\agy.proxy"`。文件只写一行 HTTP 或 HTTPS 代理 URL，例如 `http://127.0.0.1:8080`，端口以本机实际监听为准。显式指定的文件缺失、不可读或内容无效时，Web 会阻止启动 `agy`。配置中的路径在 Web 启动时读取，修改后需要重启 Web。代理文件内容在每次启动 `agy` 时读取。

没有显式设置时，Windows 会尝试读取 `PATH` 中找到的 `agy.exe` 同目录下的 `agy.proxy`。没有可选文件时，CLI 继承 Web 进程的代理环境。读到有效代理文件后，Web 为 `agy` 子进程设置 `HTTP_PROXY` 和 `HTTPS_PROXY`，仅保留本机回环的代理例外。代理监听和转发规则由已有代理程序负责。

## 网络访问方式

Codex Web 可以仅在本机使用，也可以通过受控网络跨设备访问，运行本身不依赖某个 VPN 产品。**不建议直接将服务暴露到公网**，也不建议只靠网页密码保护公网入口。跨设备使用时，建议使用带身份认证、加密和访问控制的虚拟网络，**以 Tailscale 为例**；设备须连接到同一局域网或获准互通的虚拟网络，并确认开发机与服务在线。

| 方法 | 适用场景与接入方式 | 需要配置 |
| --- | --- | --- |
| 本机浏览器 | 只在开发机使用，直接访问 `http://localhost:3000` | 无需虚拟网络或代理 |
| 局域网 + HTTPS 反向代理 | 同一可信局域网内使用；代理只监听局域网地址，转发到 Web 回环端口 | 受信任的证书、域名解析和防火墙；[Caddy 监听地址](https://caddyserver.com/docs/caddyfile/directives/bind)、[反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) |
| Tailscale + Serve（推荐示例） | 手机、电脑加入同一虚拟网络，Serve 提供私网 HTTPS 入口 | 安装登录、设备访问规则和 Serve；[官方示例](https://tailscale.com/docs/use-cases/application-testing/share-local-dev-server-with-team) |
| ZeroTier + HTTPS 反向代理 | 加入同一私有虚拟网络，授权设备后访问代理入口 | 网络成员授权、访问规则、HTTPS；[官方入门](https://docs.zerotier.com/quickstart/) |
| NetBird + HTTPS 反向代理 | 通过虚拟网络和访问策略控制设备互通 | 客户端、访问策略、HTTPS；[官方入门](https://docs.netbird.io/get-started) |
| WireGuard + HTTPS 反向代理 | 已有 VPN 或愿意自行维护隧道的环境 | 密钥、对端、路由、防火墙和 HTTPS；[官方快速开始](https://www.wireguard.com/quickstart/) |
| SSH 本地端口转发 | 已有可达 SSH 服务，临时从另一台电脑访问 | SSH 身份认证及本地转发；[OpenSSH `-L`](https://man.openbsd.org/ssh#L)。手机端需另有隧道客户端 |

上述为可选接入方式，除下方示例外，仓库不自动配置第三方网络、代理或证书，也不表示逐项实机验收通过。虚拟网络只解决受控互通，通常仍需 HTTPS 入口；不要把它等同于自动具备 HTTPS。

Web 固定监听 `127.0.0.1`，**仅连接同一 Wi-Fi 或安装 VPN 并不能直接访问开发机的 3000 端口**。跨设备入口应由受限地址上的代理/隧道转发到回环端口，保留原始 Host，配置 Web 的精确 `origin`，并允许 SSE 长连接。不要为了访问而取消 Host/Origin 检查。

临时 SSH 示例：在访问端执行 `ssh -N -L 127.0.0.1:3000:127.0.0.1:3000 user@dev-host`，再打开 `http://localhost:3000`。访问端端口必须空闲，Web origin 须仍为 `http://localhost:3000`；若已改成 HTTPS 域名，不能直接混用这个示例。Web Push 仍按项目要求使用 HTTPS。

### Tailscale HTTPS 示例

电脑及手机登录允许访问此机器的 tailnet。在 Windows 上执行仓库辅助脚本：

```powershell
scripts\windows\configure-serve.cmd
```

脚本共用 `scripts/tailscale.ts`，读取实际设备状态与域名；完全相同的私有映射幂等复用，其他 Serve/Funnel 映射或不能确认的结构拒绝覆盖。首次使用可能要求在 Tailscale 管理页启用 HTTPS/Serve。成功后复读确认私网 HTTPS → `http://127.0.0.1:3000`，将精确 HTTPS origin 写入本机配置，再手动启动 Web 服务；修改已有部署前先结束任务并停止 Web。

此示例使用仅面向虚拟网络的 Serve，不使用面向公网的 Funnel。辅助脚本把 HTTPS 地址设为默认 origin，并将原有地址保留在 allowedOrigins；新配置默认保留 localhost。手动修改 origin 不会自动添加 localhost，需要自行加入数组。不同主机地址各自登录，Cookie 根据本次访问地址设置 Secure；写请求的 Origin 必须匹配本次 Host，同时验证 CSRF。参考 [Tailscale Serve 官方说明](https://tailscale.com/docs/reference/tailscale-cli/serve)。

Linux 在宿主安装并登录 Tailscale、取得 Serve 操作权限后运行 `bash scripts/linux/configure-serve.sh`；可追加实际 Web 端口，例如 `bash scripts/linux/configure-serve.sh 3412`。Windows `-Interactive` / Linux `--interactive` 可选交互安装与登录引导；源码统一入口为 `npm run tailscale:setup`，便携首次配置也可选择接入。安装仅在明确输入 `install` 后运行，可能需要第三方安装器的管理员/sudo 权限；不启用 Funnel。详见[便携包接入流程](portable.md#tailscale-私有-https)。历史 WSL 模拟命令验证不代表真实 Linux 跨设备连接已验收。

用 `tailscale serve status` 确认目标为回环地址。在另一台 tailnet 设备访问 HTTPS 页面并登录，再确认非 tailnet 设备无法访问。手机浏览器支持时可将页面添加到主屏幕。PWA 只缓存静态外壳，离线时不能提交任务，API 和会话正文不进入 PWA 缓存。

#### 家庭宽带直连建议

在外网设备上运行 `tailscale ping 开发机名`，用 `tailscale status` 查看连接走直连还是中继。如果持续走中继，可检查光猫和路由器是否都在做 NAT，必要时请运营商协助减少一层 NAT。调整后在外网重新测试。两端网络都会影响直连，中继也能正常访问工作台。

请保留私网访问方式，不要将 Web 的 TCP 3000 或私网 HTTPS 的 TCP 443 转发到公网，也不要启用 DMZ 或 Funnel。端口配置可参考 [Tailscale 防火墙与直连说明](https://tailscale.com/kb/1181/firewalls)。

## Windows 后台运行与登录后启动

先完成构建、密码和 Node 配置，再双击 `scripts/windows/start-server.cmd`。使用当前用户隐藏运行服务，检查本实例就绪后关闭启动窗口；失败保留错误和日志路径。不要求 PowerShell 7，兼容系统内置 5.1。直接调用 `start-server.ps1` 不加 `-Background` 可前台运行。

- 状态：`scripts/windows/status-server.cmd`。
- 停止：`scripts/windows/stop-server.cmd`，先等待/中止运行任务并释放会话。通过随机令牌保护的本地管理连接停止本实例，走正常服务关闭和原生子进程清理；不批量结束 Node，也不终止其他入口启动的旧进程。
- 登录自启：`scripts/windows/install-startup.cmd`，加 `-Start` 同时立即启动。
- 移除自启：`scripts/windows/uninstall-startup.cmd` 或安装脚本加 `-Remove`。不会停止正在运行的服务。

登录自启使用 HKCU Run 的本项目专属键，由用户登录触发同一个隐藏启动入口；不再使用计划任务或 Windows 服务，不需要管理员权限。迁移时仅删除入口路径属于本项目的旧任务，同名不同命令拒绝修改。安装路径变化后重新安装；旧目录仍存在时先在旧目录卸载自启。执行策略仅作用于进程。

后台运行与登录自启是两项独立设置；便携版首次询问默认前台/后台，选择后台不会安装自启。此方案保留当前用户和桌面会话，但不保证注销后继续运行，也不保证锁屏后的桌面工具可用。真实注销/重新登录仍需实际验证。

Windows 日志 `.local/web/server.log` 按约 1 MiB 轮转。进程和管理信息也在 `.local/web`，不能分享已使用过的便携目录。非这些入口启动的旧服务须先在原终端停止，不能根据“端口被占用”自动接管或结束它。

背景与实施验收见 [后台运行方案](../design/background-running.md)。

## Linux 启停与登录后启动

先完成上面的依赖安装、构建和密码设置。脚本需要 Bash、Linux Node >=24.20.0 和 util-linux 的 `flock`，以当前普通用户执行；不安装依赖、不读取 Windows 工具。前台运行：

```sh
bash scripts/linux/start-server.sh
# 单次后台启动（不安装自启）
bash scripts/linux/start-server.sh --background
bash scripts/linux/status-server.sh
# 另一终端停止，也可在前台按 Ctrl+C
bash scripts/linux/stop-server.sh
```

启动脚本使用文件锁阻止本项目重复启动；停止脚本检查 PID、启动时间、用户、入口及工作目录，只停止本脚本管理的服务。通过 `npm start` 启动的服务仍在原终端停止。运行中的任务先中止或等待完成并释放会话。

有可用的用户级 systemd 会话时，可安装登录后自启：

```sh
bash scripts/linux/install-startup.sh --start
```

不加 `--start` 仅安装/更新自启。脚本按项目绝对路径生成 `codex-web-<路径摘要>.service`，打印确切服务名及日志命令；不同目录互不覆盖。下例将 `服务名` 替换为脚本输出：

```sh
systemctl --user status 服务名
journalctl --user -u 服务名 -f
bash scripts/linux/stop-server.sh
systemctl --user start 服务名
# 停用登录后自启，等待 Web 确认空闲后停止
systemctl --user disable 服务名
bash scripts/linux/stop-server.sh
```

服务使用安装时的 PATH，失败时有限重试，停止时由 systemd 清理整个服务进程组。Node/CLI 安装路径变化后重新运行安装脚本。systemd 不读取交互 shell 的 profile；如需代理或其他环境变量，在私有文件 `.local/web/service.env` 按 `NAME=value` 每行一项设置（不写 `export`），再重启服务。工作目录和 CLI 路径也可直接放入 Web 的 `config.json`。

脚本不启用 linger；退出用户会话后的持续运行取决于宿主配置。没有用户 systemd 会话时使用前台方式；WSL 发行版本身必须正在运行，自启安装不会让 Windows 自动启动 WSL。实际注销/登录与宿主重启仍需在部署机器验收。

## 会话接力与故障处理

升级到支持多 Agent 维护检查的版本时，旧进程使用旧版活动检查。先安排维护窗口，暂停新任务与后台事件，确认 Web 托管的 Codex、agy、第三方 ACP 和后台队列都已结束，处理待答与未知状态。新版控制器会识别缺少跨来源维护协议的旧实例。第一次切换请从旧部署的受管入口在桌面执行空闲停服，核实原 PID 已退出，备份 Web 数据后同时切换后端与匹配的前端构建。以后按正常受管重启流程操作。

源码构建可先运行 `npm run build -- --outDir .local/next-dist`。运行旧后端时直接替换网页会使纯项目创建返回 400。停服切换时保留旧 `dist/assets` 的哈希文件，复制新构建的资源，再替换 `index.html`，这样已有标签页仍可取得按需加载的文件。启动后核对受管 PID 和 HTTP，并登录验证项目与模型入口。

Web 的 Release 先确认终态，再取消订阅。所有任务空闲时会退出自身 app-server；其他任务运行时，释放可能延迟。VS Code 完成回复后也可能保留 active writer，需关闭对应项目窗口后才能由 Web 恢复。不要强杀其他客户端或手工改写原生历史。

当前 CLI 在首条消息前尚未持久化空会话。新建/Clone 不填任务时可以打开空会话并发送第一条消息；此前释放或服务空闲退出、重启会丢失该空会话，但项目文件保留。页面明确提示这一限制；不通过发送隐藏消息来伪造持久化。

提交超时/断网时结果可能未知。先刷新原生历史核对；网页不会自动重发。确认后才解锁再次提交。服务进程重启后内存去重记录失效，因此尤其需要先核对历史。Git/项目创建失败会保留已成功的目录或 Thread，按错误中给出的部分结果继续，不盲目重复创建。

登录失败先核对密码长度与错误提示；连续尝试受速率限制。CLI 故障在 Settings 查看版本/账户状态，不复制凭据到日志。需要升级 CLI 时重新生成协议并做兼容性测试。

本机实际部署状态见 [MVP 验收记录](../verification/2026-09-09-mvp.md)，以上操作说明本身不表示部署已执行。

## 备份、升级与回滚

活动任务结束后再停止自己的 Web 服务并部署。先保留上一构建，完整备份 Web 数据目录（含 SQLite 的 WAL/SHM、uploads 目录和 VAPID 密钥），然后执行 `npm ci` 与 build；图片验证依赖 sharp 的平台包，安装不要禁用其必要安装脚本。不要只备份附件数据库而遗漏实际文件。

首次启动自动迁移 Web 元数据，并在迁移前创建包含 WAL 内容的 SQLite 备份。历史附件持续保留；未认领草稿 24 小时清理，总量满时拒绝新上传。回滚保留 Web 数据和原生历史，使用旧构建；不要删除新增数据列或附件。

Web Push 需要 HTTPS、浏览器支持及用户在设置页主动授权，VAPID 身份保存在私有数据目录。通知仅含通用状态和会话入口，注销/密码修改使订阅失效。物理手机后台投递尚需真实验收，详见 [第二阶段记录](../verification/2026-09-11-phase2.md)。本轮未重启线上服务。

## 分享源码

公开源码与历史处理统一见 [发布指南](publishing.md)。
