# 无响应诊断

2026-10-03：补充 `runtime.starting` / `runtime.stopping` 采样，区分正在等待初始化、关闭与原生 RPC 响应。现场检查和下次启动安排见[双会话读取无响应排查](../verification/2026-10-03-server-unresponsive.md)；本次真实服务仍未开启诊断，未确认卡顿根因。

2026-09-22 用户确认：先加入最小诊断，再复现多个会话同时读取超时。目标是区分 Web 事件循环阻塞、原生 RPC 等待和共享项目访问的相关性，不自动重启、不重发请求、不修改锁策略。

- 默认关闭，启动时显式添加 `--diagnostics` 才启用本次运行的诊断；不保存到配置或登录自启，下次普通启动恢复关闭，也不会清除已有日志。关闭时不注册诊断采样器或 HTTP 诊断钩子。
- 启用后所有启动入口共用 `.local/web/diagnostics.jsonl`；每条包含时间、Web PID，原生进程启动/退出记录 native PID。单文件上限 1 MiB，保留一个轮转文件，写入队列也限制大小；写日志失败不能影响业务。
- 每 10 秒采样 Web CPU 增量、RSS/堆大小、事件循环延迟、HTTP/RPC 在途数与有限的等待明细。采样只读取内存，不调用原生 RPC，不唤醒空闲运行时。循环被完全卡住时采样也会停止，日志缺口是线索，不能单凭缺口断言死锁。
- HTTP 超过 1 秒、服务端错误或响应中断记录路由模板和耗时。正常 SSE 长连接单独计数，不作为慢请求；请求方法、服务端生成的请求编号可关联等待记录。
- RPC 超过 1 秒、超时、协议/进程故障记录方法、编号、耗时、原生 PID 及安全错误分类。保留超时后“不自动重试”的现有语义。
- 只记录校验后的会话 ID、项目路径摘要和计数，不记录正文、工具参数/输出、图片、文件路径、URL 查询、Cookie、Token 或原始 stderr/错误文本。
- 测试覆盖超时不重发、两个会话的等待信息、敏感信息不落盘、HTTP 等待/结束/中断、采样与日志轮转。验证后提交；运行服务重启时间另与用户协调，不能终止承载当前工作的进程。

诊断规则：CPU 增量和事件循环延迟同时升高，优先调查 Web 同步处理；Web 正常而多个 RPC 长时间等待，优先调查共享 app-server；相同项目摘要的请求同时变慢再结合具体方法判断项目资源竞争。每种现象都需证据，不能从单张累计 CPU 截图下结论。

## 默认崩溃证据

不开 `--diagnostics` 也会记录 `.local/web/lifecycle.jsonl`（含一个轮转文件）：启动、就绪、正常关闭、未捕获异常和退出码。本地控制入口拒绝停止时也记录拒绝原因；有检查问题时保留首个线程 ID、检查阶段和原因，不记录完整请求。

通过项目启动入口运行的 Web 进程默认将 Node 致命错误（包括 V8 OOM）和未捕获 JS 异常的诊断报告写入 `.local/web/crash-reports/report.*.json`，启动时保留最近 5 份。JS 异常的消息和栈沿用基础日志的凭据脱敏，报告排除环境变量及网络信息；目录为私有本地数据，不打包、不提交。它包含栈和堆统计，不是完整堆快照或 Windows 内存转储。详见 [Node 诊断报告](https://nodejs.org/api/report.html)。

项目入口在 Web 自身 Node 参数中加入 `--report-exclude-env --report-exclude-network`，不设置会传给 MCP 子进程的全局 `NODE_OPTIONS`。自定义 Node 启动命令须保留这两个参数；缺少时只保留脱敏的 JS 异常报告，关闭原生致命错误自动报告，避免 OOM 路径忽略运行时排除属性而写入环境变量。

系统强制结束进程、断电，或 Node 尚未执行初始化时失败，不能保证留下 JS 日志或 Node 报告；若后台宿主仍存活，会追加 worker 退出码。Windows 原生 `.dmp` 需要另外配置 [WER LocalDumps](https://learn.microsoft.com/en-us/windows/win32/wer/collecting-user-mode-dumps)，默认未开启，本项目不会自动修改系统注册表。没有报告不能据此断言没有崩溃。

## 复现与保留证据

更新代码后，等当前任务停稳，再使用下面对应入口带参数启动；不会自动停止现有服务。若实例正在运行但未开启诊断，后台/便携启动入口会提示先停止再重启，不会假装已开启。已经开启诊断的实例会保持原状态，直到停止。

| 入口 | 本次启用诊断 |
| --- | --- |
| 源码前台 | `npm start -- --diagnostics` |
| Windows 源码后台 | `scripts\windows\start-server.cmd --diagnostics` |
| Linux 源码 | `bash scripts/linux/start-server.sh --diagnostics`（后台再加 `--background`） |
| Windows 便携包 | `Start.cmd --diagnostics` |
| Linux 便携包 | `bash Start.sh --diagnostics` |

PowerShell 直接调用 `start-server.ps1` 同样支持 `--diagnostics`，后台再加 `-Background`。启动输出会提示诊断已启用，托管实例状态入口显示 `diagnostics: on/off`。出现本次 PID 对应的 `start` 记录且每约 10 秒出现 `sample`，才能确认这份诊断已启用；历史日志存在不代表当前已启用。

Windows 安全重启可用 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/windows/restart-server.ps1 -RequireIdle -Diagnostics` 显式为新实例启用诊断。桌面会话预检通过后默认等待 5 秒，实际执行时再检查任务是否空闲。不指定 `-Diagnostics` 时继承当前实例状态。安排成功后立即结束当前回复，稍后核实结果文件为 `success` 以及新实例诊断日志。

再次遇到读取超时，记下时间，尽量先保留 `diagnostics.jsonl` 和 `diagnostics.jsonl.1`，再决定是否重启。这些文件位于忽略的本地数据目录，不上传 GitHub。`start.pid` 是 Web Node 进程；`native_start.nativePid` 是它启动的 Codex 子进程。CPU 字段表示本次采样间隔内累计消耗的毫秒，不是百分比；与 `intervalMs` 对照判断负载。

日志不自动抓取调用栈，也不采集原生子进程的 CPU；严重卡死期间可能无法写入最后一批异步日志。若 `sample` 完全停止，只能确认采样不再推进，仍需结合现场 PID/CPU 或后续人工调用栈诊断。原生 stderr 继续只计数，RPC 错误只记录错误码和安全分类，不保存可能含对话的原文。

项目摘要使用已经返回的原生 metadata，不新增查询，不取得会话写入所有权。纯读取卡在历史分页时也能关联；若第一次 `thread/read` 本身尚未返回，则该会话没有项目摘要，不能凭空归属。等待中的会话优先纳入有限的采样明细。

## 验证记录

2026-09-22：诊断回归 6 项通过，涵盖双会话超时不重发、纯读取同项目关联、HTTP 中断与 SSE 排除、事件循环阻塞检测、日志轮转/队列压力/写入失败，以及独立测试服务真实入口的周期采样与正常关闭。隐私哨兵确认请求正文、查询路径和 Cookie 未落盘。

完整后端串行回归在审查补正前为 244 项：239 通过、5 按平台/产物条件跳过；补正后对诊断、RPC、历史和同步再次执行，54 项全部通过。项目 TypeScript 检查、诊断/RPC 模块独立类型检查和 diff 空白检查通过。审查指出的纯读取项目关联缺口已修复，并先以失败回归确认。

同日追加 `--diagnostics` 开关验证：29 项相关回归中 26 项通过、3 项 Linux 专用测试按平台跳过。覆盖真实服务默认不写日志、显式启用周期采样、普通重启不继承也不删除历史日志、Windows 5.1/7 启动参数透传、隐藏后台 worker、便携前台/后台透传和不修改配置、已有实例不被重启。Bash 语法检查及项目配置下的 TypeScript 检查通过；额外扩大至服务入口依赖的独立严格类型检查发现既有 `src/projects.ts:87` 动态索引 TS7053，本次未修改该处。独立代码审查未发现实质问题。

本次未重启真实服务，也未宣称已经复现或修复失去响应的根因；新日志需带 `--diagnostics` 启动服务才会生成。“Codex 提问只能看到文字、无法点选”后续已按[提问与更新方案](portable-updates-and-input.md)实施。
