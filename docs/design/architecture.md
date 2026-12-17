# 当前架构

Codex Web 是单用户远程客户端。React 页面通过同源 Fastify API 与 SSE 访问宿主上的 Agent。统一会话地址 `/conversations/:id` 使用平台会话 ID。协调器在当前身份和工作区内核对来源绑定，再访问 Codex Thread 或编辑器 Agent 会话。原生入口 `/sessions/:id` 仍使用 Codex Thread ID。[平台验证范围](../../README.md) · [部署指南](../guides/deployment.md)

```mermaid
flowchart LR
  Browser[桌面或手机浏览器] -->|私网 HTTPS| Serve[受限网络 HTTPS 入口]
  Serve -->|回环| Web[Fastify API 与静态页面]
  Web --> Orchestration[会话身份、绑定与轮次协调]
  Orchestration -->|stdio JSONL| Codex[官方 codex app-server]
  Orchestration -->|ACP| Agent[编辑器 Agent]
  Web --> Meta[Web SQLite 与私有附件]
  Web --> Git[受控项目与 Git 查询]
  Codex --> Native[原生 Thread 与执行历史]
  Client[VS Code 或 CLI] --> Native
```

## 模块与数据责任

| 模块 | 责任 |
| --- | --- |
| `src/server/` | 配置、认证、API、SSE、元数据、上传、Push 与响应压缩 |
| `src/orchestration/` | 平台会话身份、来源绑定、轮次协调与交接回执 |
| `src/adapters/codex/` | 原生 Thread、轮次、审批、权限和事件同步 |
| `src/adapters/antigravity/` | Antigravity 适配、ACP 会话与模型发现 |
| `src/codex/` | CLI 定位、通知目标、消息时间等共用实现，以及仍被服务入口、脚本和测试引用的兼容导出 |
| `src/projects.ts` | 一级项目发现、创建与克隆，文件访问、Git 查询与受限的远程引用刷新 |
| `src/web/` | 页面、会话交互、布局、Markdown、文件/Git 面板 |
| `scripts/` | 本地配置、协议诊断、Windows 启动与便携打包 |

Web 的 SQLite 保存平台会话与来源绑定、受管轮次、操作回执及本地元数据，登录 token 以散列保存。Codex 原生正文和工具历史取自官方 App Server。统一页面读取平台时间线，绑定的 Codex 页面还按需读取原生正文并续接原生事件。附件保存为私有文件及 Web 数据库引用。浏览器持久化布局与轻量面板选择，聊天正文保留在内存里。构建使用 TypeScript、React 和 Vite，依赖版本见 package-lock.json。

## 运行与协议

CLI 适配器按功能声明最低支持版本，采用软件包依赖的 SemVer 范围（如 Antigravity 模型目录使用 `>=1.5.25`）。通过版本检查后仍校验命令退出状态、响应结构及目标会话能力。验收覆盖下限前一版、下限本身和更高版本。

Backend 常驻，单个 app-server 按需启动并管理多个 Thread；每个 Thread 仅一个活动 Turn。stdio 参数数组启动、`shell:false`，stdout 专用于 JSONL，stderr 仅诊断。先 initialize 再 initialized，RPC ID 关联响应，服务端请求单次答复；消息有大小上限、超时和退出处理。仅排除继承的宿主会话身份变量，不改 CODEX_HOME、凭据或强制权限配置。

只读打开不抢占 writer，发送恢复原 Thread；旧会话保留原 cwd，不猜测跨系统盘符映射。提交结果未知时先核对原生历史。运行时的请求去重在本后端生命周期内有效，附件认领另存于 SQLite，重启后可与原生消息核对。中止等待原生终态；取消订阅与 writer 释放是不同事实，所有任务空闲后才能关闭自己的 runtime。共享进程仍忙时可能延迟释放，不能强杀其他客户端。[会话工作区](session-workspace.md) 记录状态、权限、附件和释放边界，[同步](session-sync.md) 记录水位、回放、分页与按需输出。

## 访问边界

服务固定监听回环，远程通过私网 HTTPS。单管理员密码、HttpOnly/Strict Cookie、精确 Host/Origin、CSRF、限速和 schema 校验覆盖业务 API/SSE。认证撤销关闭相应 SSE；断浏览器连接不停止任务。PWA 只缓存静态资源；API 与敏感数据 no-store。

项目来自 WORK_ROOT 一级项目目录；路径按宿主语义比较，Windows 折叠大小写、Linux 保留大小写。文件/Git 路径以真实目录边界校验，不因原生 Agent 权限较宽而放宽 Web 文件接口。Git 查询以参数数组执行，并禁用外部 diff 和 textconv。界面的远程刷新对选定仓库执行受限 fetch，只更新远程跟踪分支。项目创建部分失败保留已成功目录和 Thread，避免重复执行。安全 Markdown 不执行 HTML、不自动请求远程图片；输出视为不可信内容。

包含私有环境信息的早期归档已移除。当前会话/面板专项设计优先于历史接口草案；Linux 与便携安装变更见 [本轮方案](linux-support-and-docs.md)，当前验收状态见 [验证记录](../verification/2026-09-13-linux.md)。
