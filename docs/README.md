# 文档索引

[中文首页](../README_CN.md) · [English README](../README.md)

当前操作说明与历史证据分开维护；具体平台支持以最新验证记录为准。历史版本、测试数与环境不推断成当前机器状态。英文首页完整对应中文，详细文档本轮保持中文。

## 使用指南

- [源码运行与私网部署](guides/deployment.md)：配置、Windows/Linux 差异、HTTPS、备份和故障处理。
- [Windows / Linux x64 便携包](guides/portable.md)：安装选择、启动、打包与独立产物验证；[双平台验收](verification/2026-09-13-portable.md)。
- [工作台](guides/sessions.md#跨项目查看进度) · [在同一会话切换 Agent](guides/sessions.md#在同一个链接里换-agent) · [Antigravity 权限](guides/sessions.md#antigravity-的会话权限)
- [公开发布](guides/publishing.md)：干净源码、新仓库与隐私审查范围。

## 当前设计

- [Git 工作面板](superpowers/reports/2026-12-18-release-020.md#文件与-git)已支持暂存、提交、分支同步和冲突恢复。交互式变基和标签管理仍在设计中。
- [界面样式规范](design/ui-style-guide.md)记录面板间距、滚动容器、键盘焦点和设置页用色。[会话操作](guides/sessions.md) · [文件预览与编辑](superpowers/specs/2026-11-28-git-log-and-file-editor-design.md)

- [已完成轮次误报中止](design/2026-11-01-turn-completion-reconciliation.md)：纠正旧历史与迟到终态覆盖、核对重试及并发快照，保留真实中止和乱序保护；[实施计划](superpowers/plans/2026-11-01-turn-completion-reconciliation.md)与[验收报告](superpowers/reports/2026-11-01-turn-completion-reconciliation.md)。隔离验收完成，尚未部署。
- [原生扩展与富内容](design/2026-10-28-extensions-and-rich-content.arch.md)：插件、应用、MCP 目录及富内容交互的设计与实施记录。
- [Git 日志两区与文件预览弹窗](design/2026-10-23-git-history-two-sections-dialog.arch.md)：提交／文件两区，点击文件直接预览，支持连续切换、状态保留及桌面／手机布局；对应[实施计划](superpowers/plans/2026-10-23-git-history-two-sections-dialog.md)和[验收记录](verification/2026-10-23-git-history-two-sections-dialog.md)。代码已实施，尚未更新运行服务的前端资源。
- [重启前活动检查与强制重启](design/2026-10-22-restart-activity-and-force.arch.md)：同一弹窗自动列出活动，直接提供绿色“重启”或警告色“强制重启”，修复终态错误判定及检查原因丢失；[计划](superpowers/plans/2026-10-22-restart-activity-and-force.md)与[验收](verification/2026-10-22-restart-activity-and-force.md)已完成，真实服务尚未部署／重启。
- [会话轮次结果与执行过程反馈](superpowers/specs/2026-10-20-turn-outcome-feedback.md)：轮次末尾显示失败原因，区分空闲、原生重连与上一轮未完成；对应[实施计划](superpowers/plans/2026-10-20-turn-outcome-feedback.md)和[验收记录](verification/2026-10-20-turn-outcome-feedback.md)。
- [操作结果提示收敛与重启记录](superpowers/plans/2026-10-15-operation-feedback.md)：区分当前操作与历史结果，检查重启、Git、配置和额度反馈，保留未知状态保护。
- [便携更新、自启动、提问与模型目录](design/portable-updates-and-input.md)：轻量更新与恢复、品牌启动器、原生异步提问和目录刷新。
- [多访问地址](design/multiple-origins.md)：localhost 与 HTTPS 白名单、Cookie/CSRF 边界和首次可选域名。
- [国际化方案](design/2026-10-14-internationalization.arch.md)：简体中文／英文、类型安全文案、语言偏好与错误展示边界；对应[实施计划](superpowers/plans/2026-10-14-internationalization.md)和[验收记录](verification/2026-10-14-internationalization.md)。

- [当前用户后台运行](design/background-running.md)：源码/便携启停、首次偏好、用户启动项及迁移。

- [Codex 用量与重置机会](design/account-usage.md)：顶栏入口、手机面板、二次确认与幂等恢复。
- [架构](design/architecture.md)：模块、原生 Thread 与访问边界。
- [会话工作区](design/session-workspace.md)：第二阶段流程、模型/权限、附件、报告与通知；2026-09-22 固定单行顶栏与输入区收起已实施，含 mock 原型图及[验收记录](verification/2026-09-22-session-toolbar.md)。
- [会话同步与性能](design/session-sync.md)：水位、回放、gzip、历史分页、按需输出与列表性能。
- [权限核对提示](design/2026-10-14-session-ownership-notice.md)：正常加载与核对保持安静，持续未知或实际异常保留恢复入口。
- [语言控件与任务空闲重启](design/2026-10-14-language-control-and-restart.md)：语言选择框样式、浏览器验证要求和只读查询不阻碍重启的边界；对应[验收记录](verification/2026-10-14-language-control-and-restart.md)。
- [无响应诊断](design/runtime-diagnostics.md)：有界日志、进程负载、HTTP/RPC 等待及隐私边界；新增诊断需重启服务后生效。
- [工作区面板](design/workspace-panels.md)：布局、项目阅读状态、Git 历史、三标签图片预览、忽略文件显示，以及统一刷新与异步 fetch。
- [Markdown](design/markdown.md) 与 [执行过程](design/execution-process.md)：渲染、安全、折叠和可访问性；[紧凑输入、摘要同步与子 Agent 展示验收](verification/2026-09-22-compact-input-reasoning.md)。
- [Linux 支持与文档整理](design/linux-support-and-docs.md)：已批准方案、便携安装补充和实施清单。

## 验证与归档

- [2026-10-14 Tailscale 接入验收](verification/2026-10-14-tailscale-setup.md)：安装／登录／Serve 的分步授权、双平台模拟回归、旧更新器文档兼容及国际化设计边界。

- [2026-09-30 发送后刷新恢复](verification/2026-09-30-session-open-recovery.md)：打开失败的有限重试、占用保护与不重复提交回归。

- [2026-09-23 0.1.5 发布验证](verification/2026-09-23-release-015.md)：当前功能基线、双平台测试、首页选项回归及产物发布门槛。
- [2026-09-20 功能链路性能审计](verification/2026-09-20-performance-audit.md)：全量读取、Git 统计、请求取消及阅读缓存的根因与回归。

- [2026-09-20 0.1.4 发布验证](verification/2026-09-20-release-014.md)：多地址、历史图片、文件预览性能及双平台发布检查。
- [2026-09-13 Linux 验证](verification/2026-09-13-linux.md)：本轮实际环境、自动化测试、真实任务和验证边界。
- [2026-09-11 第二阶段验收](verification/2026-09-11-phase2.md)：代码/模拟浏览器通过与真实接力、手机 Push 缺口。
- [2026-09-09 MVP 验证](verification/2026-09-09-mvp.md)：协议、认证和完整 MVP 的原始版本与真实证据。

后续已实施专项设计优先于早期规划：窗口分页取代“暂不分页”；64KiB SSE 回放与原拟 8MiB 缓存预算分别记录；Markdown 已共享外壳。历史“Windows 开发机”是原场景，当前平台定位见首页。历史审批预设、接口草案与旧模块名仅用于追溯。

## 旧路径与章节映射

以下旧路径仅用于迁移追溯，不继续保留第二套正文。`specs/`、`plans/` 均原属 `docs/superpowers/`。归档的前阶段未完成项保留原始时间，后阶段结果优先。

| 原文件 | 新位置与章节 |
| --- | --- |
| `docs/deployment.md` | [guides/deployment.md](guides/deployment.md)：正文与历史实施/验收附录 |
| `docs/portable.md` | [guides/portable.md](guides/portable.md)：正文与历史实施/验收附录 |
| `docs/session-lifecycle.md` | [guides/sessions.md](guides/sessions.md)：正文与历史实施/验收附录 |
| `docs/privacy-review.md` | [guides/publishing.md](guides/publishing.md)：正文与历史实施/验收附录 |
| `docs/superpowers/specs/2026-09-11-execution-process-design.md` | [design/execution-process.md](design/execution-process.md)：正文与历史实施/验收附录 |
| `design-qa.md` | [verification/2026-09-11-phase2.md](verification/2026-09-11-phase2.md)：正文与历史实施/验收附录 |
| `docs/superpowers/specs/2026-09-13-linux-support-and-docs-design.md` | [design/linux-support-and-docs.md](design/linux-support-and-docs.md)：正文与历史实施/验收附录 |
| `docs/superpowers/plans/2026-09-11-markdown-rendering.md` | [design/markdown.md](design/markdown.md)：正文与历史实施/验收附录 |
| `docs/superpowers/specs/2026-09-11-phase2-design.md` | [design/session-workspace.md](design/session-workspace.md)：正文与历史实施/验收附录 |
| `docs/superpowers/plans/2026-09-11-phase2.md` | [design/session-workspace.md](design/session-workspace.md)：正文与历史实施/验收附录 |
| `docs/superpowers/specs/2026-09-11-session-sync-design.md` | [design/session-sync.md](design/session-sync.md)：正文与历史实施/验收附录 |
| `docs/superpowers/plans/2026-09-11-session-sync.md` | [design/session-sync.md](design/session-sync.md)：正文与历史实施/验收附录 |
| `docs/superpowers/specs/2026-09-11-session-performance-design.md` | [design/session-sync.md](design/session-sync.md)：正文与历史实施/验收附录 |
| `docs/superpowers/plans/2026-09-11-session-performance.md` | [design/session-sync.md](design/session-sync.md)：正文与历史实施/验收附录 |
| `docs/superpowers/specs/2026-09-11-workspace-panels-design.md` | [design/workspace-panels.md](design/workspace-panels.md)：正文与历史实施/验收附录 |
| `docs/superpowers/plans/2026-09-11-workspace-panels.md` | [design/workspace-panels.md](design/workspace-panels.md)：正文与历史实施/验收附录 |
| `docs/compatibility/2026-09-09-phase0.md` | [verification/2026-09-09-mvp.md](verification/2026-09-09-mvp.md)：Phase 0 协议与会话接力 |
| `docs/compatibility/2026-09-09-phase1-auth.md` | [verification/2026-09-09-mvp.md](verification/2026-09-09-mvp.md)：认证阶段 |
| `docs/compatibility/2026-09-09-mvp.md` | [verification/2026-09-09-mvp.md](verification/2026-09-09-mvp.md)：完整 MVP 阶段 |

- [0.1.10 发布验收](verification/2026-11-02-release-0110.md)
- [0.1.11 发布记录与升级说明](superpowers/reports/2026-11-29-release-0111.md)
- [0.2.0 工作台、Antigravity 与完整包迁移](superpowers/reports/2026-12-18-release-020.md)
