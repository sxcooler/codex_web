# Codex Web

[English](README.md) · [下载便携版](https://github.com/sxcooler/codex_web/releases) · [使用指南](docs/guides/sessions.md)

在自己的开发机上运行 **Codex 和 Antigravity（agy）**，用电脑或手机浏览器跟进多个项目、回复会话、处理审批。两款 CLI 可以单独使用，也可以一起用，各自沿用开发机上的登录和原生历史。

## 0.2.0 有什么新变化

- **工作台成为首页。** 在「项目」看近期进展，点进项目就能看到任务。用卡片找出等待审批或补充输入的会话，切到时间轴查看执行过程。点开任务即可在弹窗里继续对话。
- **同一会话可以换 Agent。** 例如先让 Codex 排查问题，再从模型菜单选择 Antigravity 复核。Web 会把相关要求和近期问答带到下一轮，回合详情列出交接内容和省略项。需要对方看原图时，请重新附图。
- **接入 agy。** 可按模型选择推理强度、查看用量，在发送前切换四种权限模式。只有 agy 也能新建任务。
- **多目录工作区与 Git。** 把相关目录存为一个工作区，新任务可选主目录和参考目录。在会话旁查看差异、编辑文件、暂存和提交变更、同步分支或处理冲突。

![工作台按项目展示等待审批、待输入和运行中的任务（演示数据）](docs/assets/screenshots/desktop.png)

**手机上的 Antigravity 会话与权限菜单（演示数据）**

![手机端的 agy 用量与四种权限模式](docs/assets/screenshots/mobile.png)

## 快速开始

1. 在开发机上安装并登录要用的 CLI。Codex 需独立版 **≥ 0.160.1**。把 `agy` 加入 `PATH`，模型目录需 **≥ 1.5.25**，权限切换需 **≥ 1.5.28**。
2. 从[发布页](https://github.com/sxcooler/codex_web/releases)下载并校验完整包，解压到可写目录。Windows x64 运行 `Start.cmd`，Linux x64（glibc）运行 `bash Start.sh`。按提示选择工作目录并设置 Web 密码。只用 agy 时可跳过 Codex 配置。
3. 默认打开 [localhost:3000](http://localhost:3000)，在「新任务」中选择模型。服务只监听本机，手机访问请先[配置私网 HTTPS](docs/guides/deployment.md#网络访问方式)。

**从 0.1.11 升级请用完整包。** 停止旧实例，备份 `.local/web`，把备份恢复到新安装目录后再启动。0.2.0 的运行依赖已变更，旧版不能直接使用增量包。[迁移步骤](docs/guides/portable.md#数据与升级)

## 从源码运行

需要 Node.js **≥ 24.20.0** 和 npm。使用 Git 功能需安装 Git。先创建 `~/work`（Windows 为 `%USERPROFILE%\work`），或把 `WORK_ROOT` 指向已有目录。已有 Web 密码可跳过第三步。

```sh
npm ci
npm run build
npm run auth:setup
npm start
```

[便携版](docs/guides/portable.md) · [部署与备份](docs/guides/deployment.md) · [文档索引](docs/README.md) · [MIT 许可](LICENSE)
