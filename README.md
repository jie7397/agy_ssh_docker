# Remote Docker for Antigravity IDE (`agy-remote-docker`)

无需在远程容器内安装或启动 `openssh-server`（`sshd`）、无需映射宿主机端口、无需申请额外防火墙策略，即可将 **Antigravity IDE** 直接连入任意远程服务器上的 Docker 容器，并**原生集成在自带的 `SSH (Antigravity)` 面板中**。

## 打包产出下载

- **直接下载 VSIX 安装包**：[`agy-remote-docker.vsix`](https://github.com/jie7397/agy_ssh_docker/raw/main/agy-remote-docker.vsix)

## 核心特性

- **零侵入免 `sshd` / 免端口映射**：通过宿主机 SSH + `docker exec` 自动注入轻量静态单文件 Agent（`agy-ctr-agent`，支持 Linux `x86_64` / `arm64`），直接承载 SSH Shell、端口转发与 SFTP。
- **原生集成 `SSH (Antigravity)`**：已连接容器自动生成 `docker.<宿主机>.<容器名>` 记录展示在 `SSH (Antigravity)` 列表中，并记住容器内打开过的历史目录；同名容器重建后下次连接自动秒级自愈重注入。
- **完整支持跳板机 / Relay ProxyCommand**：无缝复用 `~/.ssh/config` 中的 `ProxyCommand`、`ControlMaster`、跳板机与指纹/扫码认证。
- **容器无外网自动离线预装 IDE Server**：当检测到远程容器无法直连外网下载 Antigravity IDE Server 时，自动由本机代下载并缓存至宿主机 `~/.antigravity-ctr/cache/`，再解压进容器，后续同宿主机新容器秒装。
- **全量容器分组展示与一键检索**：自动列出宿主机全部运行中与已停止容器（支持最近打开、个人容器置顶分组与实时关键字过滤），未运行时支持一键启动并连接。

## 安装方式

### 方式一：图形界面安装（推荐，跨平台通用）

1. 下载本仓库中的 [`agy-remote-docker.vsix`](https://github.com/jie7397/agy_ssh_docker/raw/main/agy-remote-docker.vsix)。
2. 打开 **Antigravity IDE**，按 `Cmd + Shift + P`（macOS）或 `Ctrl + Shift + P`（Windows / Linux）。
3. 输入并选择 **`Extensions: Install from VSIX...`**，选中下载好的 `agy-remote-docker.vsix`。
4. 安装完成后执行 **`Developer: Reload Window`** 重新加载窗口即可。

### 方式二：命令行一键安装（macOS）

```bash
"/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" --install-extension ./agy-remote-docker.vsix --force
```

## 使用方法

### 1. 连接远程 Docker 容器（3 种入口任选其一）

- **入口 A（左下角快捷按钮）**：点击 IDE 左下角状态栏的 **`Docker Connect`**；
- **入口 B（SSH 面板顶部按钮）**：打开左侧 `SSH (Antigravity)` 面板，点击标题栏右上角的 **容器图标**（`Connect to Remote Docker Container...`）；
- **入口 C（右键宿主机直连）**：在 `SSH (Antigravity)` 列表中直接**右键任意宿主机** -> 选择 **`Docker: Connect Container / Open Container Folder...`**（跳过选机器步骤，直接列出该机器上的所有 Docker 容器）。

按提示完成两步即可进入容器：
1. **选择宿主机**：直接点选 `~/.ssh/config` 中的机器列表，或在输入框直接输入 `user@ip`（如 `root@192.168.1.10`）回车。
2. **选择 Docker 容器**：在全量容器列表中点选目标容器（或直接输入容器名回车），IDE 将自动打开新窗口连入容器工作目录。

### 2. 后续快速重连与打开容器目录

- 连接过一次后，容器会以 **`docker.<宿主机>.<容器名>`** 直接出现在 `SSH (Antigravity)` 面板中，展开即可看到之前打开过的容器内目录，点击即可一键直连。
- 需要打开容器内其他目录时，右键该 `docker.<宿主机>.<容器名>` 条目 -> **`Docker: Connect Container / Open Container Folder...`**，输入目标路径（如 `/workspace`）即可。

### 3. 管理或移除容器记录

在 `SSH (Antigravity)` 列表中右键 `docker.<宿主机>.<容器名>` -> 选择 **`Docker: Manage or Remove Container...`**：
- 打开容器内指定文件夹
- 启动（`docker start`）/ 重启（`docker restart`）该远程容器
- 手动触发 **离线预装 Antigravity IDE Server**
- 从 `SSH (Antigravity)` 列表中移除该容器配置（不影响远程正在运行的容器）

## 从源码编译与打包

环境要求：Node.js 18+、Go 1.21+

```bash
# 1. 交叉编译容器内 Go 静态二进制（Linux amd64 / arm64）
cd agent
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o ../resources/bin/agy-ctr-agent-linux-amd64 .
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o ../resources/bin/agy-ctr-agent-linux-arm64 .
cd ..

# 2. 安装依赖、编译 TypeScript 并打包 VSIX
npm install
npm run compile
npm run package
```

## License

MIT
