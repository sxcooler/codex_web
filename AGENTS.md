# 协作规则

- 只有用户明确肯定的指示或确认，才可以开始实施。
- 询问语气一般视为讨论，例如“可不可以”“能不能”“是否应该”；先分析、说明方案，不能自行视为实施授权。
- 讨论阶段可以进行必要的只读检查；修改代码、配置、依赖、运行状态，以及提交、推送、发布等实施操作，应在用户明确授权的范围内进行。
- 用户已明确确认的范围可持续执行，不必反复请求同一授权；新增范围需另行确认。
- 每次交付时判断直接更新dist是否会造成codex_web使用问题，若不会则更新dist，并判断本次修改是否需要重启服务，均告知用户。
- CLI 功能按软件包依赖的最低支持版本（`>=`）校验。按语义化版本比较，达到下限后校验实际响应。回归覆盖低于、等于和高于下限的版本，包括跨位数升级。

## 文档与临时目录

- 架构与设计文档统一放在 `docs/design/`，相关图片放在 `docs/assets/`；计划、规格和报告沿用 `docs/superpowers/` 下的对应目录。
- 不得创建或重新生成仓库根目录的 `codex-drive/`、`.superpowers/`；技能中的默认输出目录与此冲突时，以本规则为准。
- 临时协作记录、调试日志等放在被忽略的 `.local/` 下；Playwright 自动生成的 `.playwright-mcp/` 也不纳入版本控制。

## 真实 CLI 验收

- 验证 Web 与 agy、Codex 或其他 CLI 的日常交互时，只隔离 Web 实例、数据目录、端口和测试项目。CLI 沿用当前用户已安装的程序、原生用户目录和已有登录状态，无需提供专用 QA 账号或 profile，也无需复制凭据。
- 真实 Web 与 CLI 验收使用 `tests/fixtures/real-cli-qa.ts` 中的 `withRealCliQa`，通过 `qa.startWeb(启动, 停止)` 登记服务。agy 源码验收运行 `node tests/provider-agy.integration.ts`，便携验收先将 `PROVIDER_QA_PORTABLE_DIR` 指向全新解压目录。无论验收结论如何，先停该次 Web，核对本次独占工作目录、启动前后的原生身份、会话创建记录和项目登记键。通过原生接口删除核实属于本次验收的会话（包括未分配到项目的会话），再删除项目和本次临时目录。停止、归属或删除结果无法核实时保留现场并报告路径。
- 显式运行 agy 验收时，在首次发送前登记会话基线，结束时按 Web 和 CLI 回执核对原生清理预览，随后清理对应 UUID 的会话资料目录。

## Codex 原生存储与 writer 专项 QA

- 直接写入合成原生会话、测试 SQLite 或 writer 租约的专项，优先使用模拟原生对端。确需实际 App Server 时，用 `node scripts/native-qa.ts <QA 入口>` 启动，并通过 `openNativeQaRuntime` 取得已核对原生 home 的 Runtime 及目录。Windows writer 测试入口为 `tests/native-writer-handoff.integration.ts`。
- QA 的原生 home、SQLite、Web 数据和工作目录使用本次运行返回的独立目录。读取会同步目录的 `/api/project-catalog` 前，使用 `new Projects(paths.workRoot)` 和 `paths.dataDir` 建 Web 实例。测试只写入合成数据，禁止复制日常登录、会话或数据库。

## Windows Web 服务重启

- 使用 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/windows/restart-server.ps1 -RequireIdle` 安排重启。交互式桌面预检通过后默认等待 5 秒，执行前再次检查活动任务，有任务则取消。只做预检时加 `-CheckOnly`。
- 调用成功后告知用户执行时间并立即结束回复，勿跨越重启时间继续工作；重连后读取命令输出的结果文件，`success` 才表示重启验证成功。
- 脚本拒绝接管未受管的服务，按报错提示在桌面 PowerShell 手动恢复，禁止自行批量杀进程。

- 安排重启的回复须附重启验证结果文件的可点击链接；排程成功与实际重启验证成功分别报告。

## 界面验证

- 设计、修改或审阅界面时，遵循[项目界面样式规范](docs/design/ui-style-guide.md)，按其中的控件间距、面板布局和焦点规则复检。
- 每次修改界面，交付前必须在浏览器中走过受影响的入口与操作，并查看截图；仅类型检查、构建或无水平溢出断言不算界面验收。
- 涉及共用控件或国际化时，检查桌面与窄屏、中英文、键盘焦点及相邻控件的间距和对齐；记录实际通过项与未验证范围。
