import * as cp from 'child_process';
import * as fs from 'fs';
import * as https from 'https';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  buildServerSshArgs,
  ensureLocalAgentKey,
  getEnrichedEnv,
  getLocalCtrDir,
  getSshConfigUserForAlias,
  getSshExecutable,
  validateContainerName,
  validateContainerUser,
} from './sshConfig';
import { ContainerInspectInfo, ContainerSummary, RemoteServerConfig } from './types';

export const AGENT_VERSION = '0.1.0';
export const CACHE_SCHEMA_VERSION = `${AGENT_VERSION}-v2`;

/**
 * Self-healing host-side bootstrapper installed at `~/.antigravity-ctr/cache/enter-ctr.sh`.
 *
 * Handles BOTH:
 * 1) `--inspect <container> [user]`: checks container state, injects agent/keys if container is new or recreated, returns JSON runtime info.
 * 2) `<container> [user]` (invoked directly by OpenSSH ProxyCommand):
 *    Silently self-heals a newly recreated same-name container in <0.2s (no stdout pollution!)
 *    and execs `agy-ctr-agent --stdio`.
 */
export const ENTER_CTR_SCRIPT = `#!/bin/sh
set -e

MODE="stdio"
if [ "$1" = "--inspect" ]; then
  MODE="inspect"
  shift
fi

CTR="$1"
CTR_USER="$2"
CACHE="$HOME/.antigravity-ctr/cache"

if [ -z "$CTR" ]; then
  echo "agy-remote-docker: missing container name" >&2
  exit 1
fi

export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"

DOCKER="docker"
if ! docker ps >/dev/null 2>&1; then
  if sudo -n docker ps >/dev/null 2>&1; then
    DOCKER="sudo -n docker"
  fi
fi

STATE=$($DOCKER inspect -f '{{.State.Status}}' "$CTR" 2>/dev/null || echo "missing")
if [ "$STATE" = "missing" ]; then
  echo "ERR_CONTAINER_MISSING: container '$CTR' does not exist on host" >&2
  exit 4
fi
if [ "$STATE" = "exited" ] || [ "$STATE" = "created" ]; then
  $DOCKER start "$CTR" >/dev/null 2>&1 || true
  STATE=$($DOCKER inspect -f '{{.State.Status}}' "$CTR" 2>/dev/null || echo "$STATE")
fi
if [ "$STATE" != "running" ]; then
  echo "ERR_CONTAINER_NOT_RUNNING: container '$CTR' state is '$STATE'" >&2
  exit 3
fi

set --
if [ -n "$CTR_USER" ]; then
  set -- -u "$CTR_USER"
fi

# Self-heal: inject agy-ctr-agent + authorized_keys + persistent hostkey if missing or version-mismatched
NEED_INJECT=0
if ! $DOCKER exec "$@" "$CTR" sh -c '
  DIR="\${HOME:-/root}/.antigravity-ctr"
  [ -x "$DIR/agy-ctr-agent" ] || DIR="/tmp/.antigravity-ctr-$(id -u)"
  [ -x "$DIR/agy-ctr-agent" ] && [ -f "$DIR/authorized_keys" ] && [ -f "$DIR/ssh_host_ed25519_key" ]
' >/dev/null 2>&1; then
  NEED_INJECT=1
fi

if [ "$MODE" = "inspect" ]; then
  # On explicit IDE connect, also verify agent binary version inside container matches host cache
  WANT_VER=$(cat "$CACHE/version" 2>/dev/null || echo "")
  CUR_VER=$($DOCKER exec "$@" "$CTR" sh -c '
    DIR="\${HOME:-/root}/.antigravity-ctr"
    [ -x "$DIR/agy-ctr-agent" ] || DIR="/tmp/.antigravity-ctr-$(id -u)"
    "$DIR/agy-ctr-agent" --version 2>/dev/null || true
  ' 2>/dev/null || true)
  case "$CUR_VER" in
    *"${AGENT_VERSION}"*) ;;
    *) NEED_INJECT=1 ;;
  esac
fi

if [ "$NEED_INJECT" = "1" ]; then
  ARCH=$($DOCKER exec "$CTR" uname -m | tr -d '\\r\\n')
  case "$ARCH" in
    x86_64|amd64) BIN_NAME="agy-ctr-agent-linux-amd64" ;;
    aarch64|arm64) BIN_NAME="agy-ctr-agent-linux-arm64" ;;
    *) echo "Unsupported container architecture: $ARCH" >&2; exit 5 ;;
  esac

  if [ ! -f "$CACHE/$BIN_NAME" ]; then
    echo "ERR_CACHE_ARCH_MISSING:$BIN_NAME" >&2
    exit 6
  fi

  # Generate persistent hostkey once on host if missing (via ssh-keygen or container agent --setup)
  if [ ! -f "$CACHE/ssh_host_ed25519_key" ]; then
    if command -v ssh-keygen >/dev/null 2>&1; then
      ssh-keygen -t ed25519 -N "" -f "$CACHE/ssh_host_ed25519_key" -q >/dev/null 2>&1
      rm -f "$CACHE/ssh_host_ed25519_key.pub"
    fi
  fi

  FILES="authorized_keys $BIN_NAME"
  if [ -f "$CACHE/ssh_host_ed25519_key" ]; then
    FILES="$FILES ssh_host_ed25519_key"
  fi

  tar -cf - -C "$CACHE" $FILES | $DOCKER exec -i "$@" "$CTR" sh -c '
    set -e
    UID_NUM=$(id -u)
    DIR="\${HOME:-/root}/.antigravity-ctr"
    if [ "\${HOME:-}" = "/" ] && [ "$UID_NUM" != "0" ]; then
      DIR="/tmp/.antigravity-ctr-$UID_NUM"
    fi
    mkdir -p "$DIR" 2>/dev/null || DIR="/tmp/.antigravity-ctr-$UID_NUM"
    mkdir -p "$DIR" && chmod 700 "$DIR"
    tar -xf - -C "$DIR"
    mv -f "$DIR"/agy-ctr-agent-linux-* "$DIR/agy-ctr-agent"
    chmod 755 "$DIR/agy-ctr-agent"
    chmod 600 "$DIR/authorized_keys"
    [ -f "$DIR/ssh_host_ed25519_key" ] && chmod 600 "$DIR/ssh_host_ed25519_key"
    "$DIR/agy-ctr-agent" --dir "$DIR" --setup >/dev/null
  ' >/dev/null

  # Backfill persistent hostkey to host cache if host lacked ssh-keygen
  if [ ! -f "$CACHE/ssh_host_ed25519_key" ]; then
    $DOCKER exec "$@" "$CTR" sh -c '
      DIR="\${HOME:-/root}/.antigravity-ctr"
      [ -f "$DIR/ssh_host_ed25519_key" ] || DIR="/tmp/.antigravity-ctr-$(id -u)"
      cat "$DIR/ssh_host_ed25519_key"
    ' > "$CACHE/ssh_host_ed25519_key" 2>/dev/null || true
    chmod 600 "$CACHE/ssh_host_ed25519_key" 2>/dev/null || true
  fi
fi

# Auto-unpack any preloaded offline Antigravity IDE Server tarball cached on host!
for TARBALL in "$CACHE"/reh-*.tar.gz; do
  [ -f "$TARBALL" ] || break
  META_FILE="\${TARBALL%.tar.gz}.meta"
  [ -f "$META_FILE" ] || continue
  REL_TARGET_DIR=$(head -n 1 "$META_FILE")
  REL_SERVER_BIN=$(sed -n '2p' "$META_FILE")
  ARCH_TAG=$(sed -n '3p' "$META_FILE")
  CTR_ARCH=$($DOCKER exec "$CTR" uname -m | tr -d '\\r\\n')
  case "$CTR_ARCH" in
    x86_64|amd64) NORM_ARCH="x64" ;;
    aarch64|arm64) NORM_ARCH="arm" ;;
    *) NORM_ARCH="" ;;
  esac
  if [ "$NORM_ARCH" = "$ARCH_TAG" ] && [ -n "$REL_TARGET_DIR" ]; then
    if ! $DOCKER exec "$@" "$CTR" sh -c '[ -x "\${HOME:-/root}/$1" ]' sh "$REL_SERVER_BIN" >/dev/null 2>&1; then
      $DOCKER exec -i "$@" "$CTR" sh -c '
        TARGET="\${HOME:-/root}/$1"
        TMP_TARGET="\${TARGET}.tmp.$$"
        mkdir -p "$TMP_TARGET" &&
        tar -xzf - -C "$TMP_TARGET" &&
        rm -rf "$TARGET" &&
        mv "$TMP_TARGET" "$TARGET"
      ' sh "$REL_TARGET_DIR" < "$TARBALL" >/dev/null 2>&1 || true
    fi
  fi
done

if [ "$MODE" = "inspect" ]; then
  exec $DOCKER exec "$@" "$CTR" sh -c '
    DIR="\${HOME:-/root}/.antigravity-ctr"
    [ -x "$DIR/agy-ctr-agent" ] || DIR="/tmp/.antigravity-ctr-$(id -u)"
    exec "$DIR/agy-ctr-agent" --dir "$DIR" --inspect
  '
fi

exec $DOCKER exec -i "$@" "$CTR" sh -c '
  DIR="\${HOME:-/root}/.antigravity-ctr"
  [ -x "$DIR/agy-ctr-agent" ] || DIR="/tmp/.antigravity-ctr-$(id -u)"
  exec "$DIR/agy-ctr-agent" --dir "$DIR" --stdio
'
`;

function spawnSshOnce(
  server: RemoteServerConfig,
  remoteScript: string,
  extraSshArgs: string[],
  stdinBuffer?: Buffer,
  timeoutMs = 60000
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const sshBin = getSshExecutable();
    // Encode script as single-line base64 so bastion/BILS shells (e.g. DOORGOD)
    // that reject multiline SSH command arguments work reliably while keeping fd 0 free for stdinBuffer.
    const b64 = Buffer.from(remoteScript, 'utf8').toString('base64');
    const singleLineCmd = `sh -c 'eval "$(printf %s ${b64} | base64 -d)"'`;
    const connectTimeoutSec = Math.max(15, Math.min(45, Math.floor(timeoutMs / 1000)));
    const args = [
      '-T',
      '-o',
      `ConnectTimeout=${connectTimeoutSec}`,
      ...extraSshArgs,
      ...buildServerSshArgs(server),
      singleLineCmd,
    ];
    const child = cp.spawn(sshBin, args, {
      env: getEnrichedEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`SSH 连接超时 (${Math.round(timeoutMs / 1000)}s，如弹出 Relay 指纹/扫码请确认): ${server.label}`));
    }, timeoutMs);

    child.stdout.on('data', (d: Buffer) => stdoutChunks.push(d));
    child.stderr.on('data', (d: Buffer) => stderrChunks.push(d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        code: code ?? 1,
      });
    });

    if (stdinBuffer) {
      child.stdin.write(stdinBuffer);
    }
    child.stdin.end();
  });
}

async function runSshCommand(
  server: RemoteServerConfig,
  remoteScript: string,
  stdinBuffer?: Buffer,
  timeoutMs = 60000
): Promise<{ stdout: string; stderr: string; code: number }> {
  // Automatically accept & save host keys for newly added SSH hosts
  // where non-TTY background `ssh` would otherwise fail with "Host key verification failed."
  const res = await spawnSshOnce(
    server,
    remoteScript,
    ['-o', 'StrictHostKeyChecking=accept-new'],
    stdinBuffer,
    timeoutMs
  );

  if (
    res.code !== 0 &&
    /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key in/i.test(
      res.stderr
    )
  ) {
    const nullKnownHosts = process.platform === 'win32' ? 'NUL' : '/dev/null';
    return spawnSshOnce(
      server,
      remoteScript,
      [
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        `UserKnownHostsFile=${nullKnownHosts}`,
      ],
      stdinBuffer,
      timeoutMs
    );
  }

  return res;
}

function inferContainerState(rawState: string | undefined, rawStatus: string | undefined): string {
  const s = (rawState || '').trim().toLowerCase();
  if (s) {
    return s;
  }
  const st = (rawStatus || '').trim();
  if (/^up\b/i.test(st)) {
    return 'running';
  }
  if (/^exited\b/i.test(st)) {
    return 'exited';
  }
  if (/^created\b/i.test(st)) {
    return 'created';
  }
  if (/^paused\b/i.test(st)) {
    return 'paused';
  }
  return st.split(/\s+/)[0]?.toLowerCase() || 'unknown';
}

export async function listRemoteContainers(
  server: RemoteServerConfig
): Promise<ContainerSummary[]> {
  const script = `
export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
DOCKER="docker"
if ! docker ps >/dev/null 2>&1; then
  if sudo -n docker ps >/dev/null 2>&1; then
    DOCKER="sudo -n docker"
  fi
fi
$DOCKER ps -a --format 'AGYCTR\t{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.State}}' 2>/dev/null || $DOCKER ps -a --format 'AGYCTR\t{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}'
`;
  const res = await runSshCommand(server, script, undefined, 60000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `docker ps 执行失败 (exit ${res.code})`);
  }

  const items: ContainerSummary[] = [];
  const seenNames = new Set<string>();

  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('AGYCTR\t')) {
      continue;
    }
    const [, id, rawName, image, status, state] = trimmed.split('\t');
    const cleanName = (rawName || '').split(',')[0].trim().replace(/^\/+/, '');
    if (cleanName && !seenNames.has(cleanName)) {
      seenNames.add(cleanName);
      items.push({
        id: (id || '').trim(),
        name: cleanName,
        image: (image || '').trim(),
        status: (status || '').trim(),
        state: inferContainerState(state, status),
      });
    }
  }

  const preferredUser = (
    server.user ||
    (server.mode === 'sshConfig' ? getSshConfigUserForAlias(server.sshHostAlias) : undefined) ||
    os.userInfo().username ||
    ''
  ).toLowerCase();

  items.sort((a, b) => {
    const aOwn = preferredUser && a.name.toLowerCase().includes(preferredUser) ? 0 : 1;
    const bOwn = preferredUser && b.name.toLowerCase().includes(preferredUser) ? 0 : 1;
    if (aOwn !== bOwn) {
      return aOwn - bOwn;
    }
    const aRun = a.state === 'running' ? 0 : 1;
    const bRun = b.state === 'running' ? 0 : 1;
    if (aRun !== bRun) {
      return aRun - bRun;
    }
    return a.name.localeCompare(b.name);
  });

  return items;
}

export async function controlRemoteContainer(
  server: RemoteServerConfig,
  containerName: string,
  action: 'start' | 'restart'
): Promise<void> {
  validateContainerName(containerName);
  const script = `
export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
DOCKER="docker"
docker ps >/dev/null 2>&1 || DOCKER="sudo -n docker"
$DOCKER ${action} '${containerName}'
`;
  const res = await runSshCommand(server, script, undefined, 30000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `docker ${action} 失败`);
  }
}

async function createTarGzBuffer(files: Array<{ name: string; content?: Buffer; srcPath?: string; mode: number }>): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctr-pkg-'));
  try {
    const names: string[] = [];
    for (const f of files) {
      const dst = path.join(tmpDir, f.name);
      if (f.srcPath) {
        fs.copyFileSync(f.srcPath, dst);
      } else if (f.content) {
        fs.writeFileSync(dst, f.content);
      }
      fs.chmodSync(dst, f.mode);
      names.push(f.name);
    }
    const tarOut = path.join(tmpDir, 'bundle.tar.gz');
    await new Promise<void>((resolve, reject) => {
      const proc = cp.spawn('tar', ['-czf', tarOut, '-C', tmpDir, ...names], {
        env: getEnrichedEnv(),
      });
      let errText = '';
      proc.stderr.on('data', (d) => (errText += d.toString()));
      proc.on('error', reject);
      proc.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`tar 打包失败: ${errText}`))
      );
    });
    return fs.readFileSync(tarOut);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function prepareRemoteContainer(
  context: vscode.ExtensionContext,
  server: RemoteServerConfig,
  containerName: string,
  containerUser: string | undefined,
  log: vscode.OutputChannel,
  progress?: vscode.Progress<{ message?: string }>
): Promise<ContainerInspectInfo> {
  validateContainerName(containerName);
  validateContainerUser(containerUser);

  const keyBundle = await ensureLocalAgentKey();

  progress?.report({ message: `检查服务器 ${server.label} 与容器 ${containerName}...` });
  log.appendLine(`[Bootstrap] Probing ${server.label} -> container ${containerName}`);

  const probeScript = `
export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
DOCKER="docker"
docker ps >/dev/null 2>&1 || DOCKER="sudo -n docker"
STATE=$($DOCKER inspect -f '{{.State.Status}}' '${containerName}' 2>/dev/null || echo "missing")
if [ "$STATE" != "running" ]; then
  echo "STATE=$STATE"
  exit 0
fi
CTR_ARCH=$($DOCKER exec '${containerName}' uname -m | tr -d '\\r\\n')
CACHE_VER=$(cat ~/.antigravity-ctr/cache/version 2>/dev/null || echo "none")
HAS_BIN="no"
case "$CTR_ARCH" in
  x86_64|amd64) [ -f ~/.antigravity-ctr/cache/agy-ctr-agent-linux-amd64 ] && HAS_BIN="yes"; BIN_ARCH="amd64" ;;
  aarch64|arm64) [ -f ~/.antigravity-ctr/cache/agy-ctr-agent-linux-arm64 ] && HAS_BIN="yes"; BIN_ARCH="arm64" ;;
  *) BIN_ARCH="unknown" ;;
esac
HAS_SCRIPT="no"
[ -f ~/.antigravity-ctr/cache/enter-ctr.sh ] && HAS_SCRIPT="yes"
HAS_KEY="no"
grep -qxF '${keyBundle.publicKey}' ~/.antigravity-ctr/cache/authorized_keys 2>/dev/null && HAS_KEY="yes"
# Check if container lacks wget and lacks IDE server (for auto offline preload check)
HAS_WGET=$($DOCKER exec '${containerName}' sh -c 'command -v wget >/dev/null 2>&1 && echo yes || echo no' 2>/dev/null || echo no)
echo "STATE=running"
echo "BIN_ARCH=$BIN_ARCH"
echo "CACHE_VER=$CACHE_VER"
echo "HAS_BIN=$HAS_BIN"
echo "HAS_SCRIPT=$HAS_SCRIPT"
echo "HAS_KEY=$HAS_KEY"
echo "HAS_WGET=$HAS_WGET"
`;

  const probeRes = await runSshCommand(server, probeScript, undefined, 25000);
  if (probeRes.code !== 0) {
    throw new Error(`无法连接宿主机 ${server.label}: ${probeRes.stderr.trim()}`);
  }

  const kv: Record<string, string> = {};
  for (const line of probeRes.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }

  if (kv.STATE === 'missing') {
    throw new Error(`服务器上未找到名为 "${containerName}" 的 Docker 容器`);
  }

  if (kv.STATE !== 'running') {
    const choice = await vscode.window.showWarningMessage(
      `容器 "${containerName}" 当前处于 ${kv.STATE} 状态，是否立即启动它并连接？`,
      { modal: true },
      '启动并连接'
    );
    if (choice !== '启动并连接') {
      throw new Error('已取消连接（容器未运行）');
    }
    progress?.report({ message: `正在启动容器 ${containerName}...` });
    await controlRemoteContainer(server, containerName, 'start');
    return prepareRemoteContainer(context, server, containerName, containerUser, log, progress);
  }

  const binArch = kv.BIN_ARCH;
  if (binArch !== 'amd64' && binArch !== 'arm64') {
    throw new Error(`暂不支持该容器 CPU 架构: ${binArch}`);
  }

  const needPushCache =
    kv.CACHE_VER !== CACHE_SCHEMA_VERSION ||
    kv.HAS_BIN !== 'yes' ||
    kv.HAS_SCRIPT !== 'yes' ||
    kv.HAS_KEY !== 'yes';

  if (needPushCache) {
    progress?.report({ message: `首次同步轻量容器服务 agy-ctr-agent (${binArch})...` });
    const binName = `agy-ctr-agent-linux-${binArch}`;
    const localBinPath = path.join(context.extensionPath, 'resources', 'bin', binName);
    if (!fs.existsSync(localBinPath)) {
      throw new Error(`插件资源中缺少预编译二进制: ${localBinPath}`);
    }

    const bundle = await createTarGzBuffer([
      { name: 'version', content: Buffer.from(`${CACHE_SCHEMA_VERSION}\n`, 'utf8'), mode: 0o600 },
      { name: 'enter-ctr.sh', content: Buffer.from(ENTER_CTR_SCRIPT, 'utf8'), mode: 0o755 },
      {
        name: 'authorized_keys',
        content: Buffer.from(keyBundle.authorizedKeysContent, 'utf8'),
        mode: 0o600,
      },
      { name: binName, srcPath: localBinPath, mode: 0o755 },
    ]);

    log.appendLine(
      `[Bootstrap] Uploading host cache (${(bundle.length / 1024 / 1024).toFixed(2)} MB compressed) to ${server.label}`
    );

    const uploadRes = await runSshCommand(
      server,
      'mkdir -p ~/.antigravity-ctr/cache && chmod 700 ~/.antigravity-ctr ~/.antigravity-ctr/cache && tar -xzf - -C ~/.antigravity-ctr/cache',
      bundle,
      90000
    );
    if (uploadRes.code !== 0) {
      throw new Error(`上传 agy-ctr-agent 失败: ${uploadRes.stderr.trim()}`);
    }
  }

  progress?.report({ message: `正在注入并检查容器环境 ${containerName}...` });
  const inspectRes = await runSshCommand(
    server,
    `sh ~/.antigravity-ctr/cache/enter-ctr.sh --inspect '${containerName}' '${containerUser || ''}'`,
    undefined,
    45000
  );
  if (inspectRes.code !== 0) {
    throw new Error(`初始化容器内服务失败: ${inspectRes.stderr.trim() || inspectRes.stdout.trim()}`);
  }

  const info = JSON.parse(inspectRes.stdout.trim()) as ContainerInspectInfo;
  log.appendLine(`[Bootstrap] Container ready: ${JSON.stringify(info)}`);

  // Default local-cache acceleration: always preload REH IDE Server from local Mac cache
  // (`~/.antigravity-ctr/reh-cache/`) into host & container whenever missing, avoiding slow
  // 30-40 KB/s IDC outbound downloads from edgedl.me.gvt1.com.
  const cfg = vscode.workspace.getConfiguration('agyRemoteDocker');
  const autoPreload = cfg.get<boolean>(
    'autoPreloadIdeServer',
    cfg.get<boolean>('autoPreloadIdeServerIfOffline', true)
  );
  if (autoPreload) {
    await maybeAutoPreloadIdeServer(server, containerName, containerUser, info, log, progress);
  }

  return info;
}

interface IdeProductInfo {
  ideVersion: string;
  commit: string;
  quality: string;
  serverApplicationName: string;
  serverDataFolderName: string;
}

function readIdeProductInfo(): IdeProductInfo | null {
  try {
    const productPath = path.join(vscode.env.appRoot, 'product.json');
    if (!fs.existsSync(productPath)) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(productPath, 'utf8'));
    if (!raw.ideVersion || !raw.commit || !raw.serverDataFolderName) {
      return null;
    }
    return {
      ideVersion: raw.ideVersion,
      commit: raw.commit,
      quality: raw.quality || 'stable',
      serverApplicationName: raw.serverApplicationName || 'antigravity-ide-server',
      serverDataFolderName: raw.serverDataFolderName || '.antigravity-ide-server',
    };
  } catch {
    return null;
  }
}

function buildRehDownloadUrls(prod: IdeProductInfo, serverArch: 'x64' | 'arm'): string[] {
  const tarballName =
    prod.quality === 'insider'
      ? 'Antigravity IDE - Insiders-reh.tar.gz'
      : 'Antigravity IDE-reh.tar.gz';
  const serverDownloadPath = `${prod.quality}/${prod.ideVersion}-${prod.commit}/linux-${serverArch}/${encodeURIComponent(tarballName).replace(/%2F/g, '/')}`;
  return [
    `https://edgedl.me.gvt1.com/edgedl/release2/j0qc3/antigravity/${serverDownloadPath}`,
    `https://redirector.gvt1.com/edgedl/release2/j0qc3/antigravity/${serverDownloadPath}`,
    `https://edgedl.me.gvt1.com/edgedl/antigravity/${serverDownloadPath}`,
    `https://redirector.gvt1.com/edgedl/antigravity/${serverDownloadPath}`,
  ];
}

async function maybeAutoPreloadIdeServer(
  server: RemoteServerConfig,
  containerName: string,
  containerUser: string | undefined,
  info: ContainerInspectInfo,
  log: vscode.OutputChannel,
  progress?: vscode.Progress<{ message?: string }>
): Promise<void> {
  const prod = readIdeProductInfo();
  if (!prod) {
    return;
  }
  const serverArch: 'x64' | 'arm' = info.arch === 'arm64' ? 'arm' : 'x64';
  const relBin = `${prod.serverDataFolderName}/bin/${prod.ideVersion}-${prod.commit}/bin/${prod.serverApplicationName}`;
  const uFlag = containerUser ? `-u '${containerUser}'` : '';

  const checkScript = `
export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
DOCKER="docker"
docker ps >/dev/null 2>&1 || DOCKER="sudo -n docker"
if $DOCKER exec ${uFlag} '${containerName}' sh -c '[ -x "${info.home}/${relBin}" ]' >/dev/null 2>&1; then
  echo "INSTALLED"
else
  echo "MISSING"
fi
`;
  const checkRes = await runSshCommand(server, checkScript, undefined, 20000);
  if (checkRes.stdout.includes('INSTALLED')) {
    return;
  }

  log.appendLine(
    `[LocalCachePreload] IDE Server missing in ${containerName}@${server.label}; syncing via local Mac REH cache...`
  );
  try {
    await preloadIdeServerOffline(
      server,
      containerName,
      containerUser,
      log,
      progress,
      serverArch,
      info.home
    );
  } catch (err) {
    log.appendLine(`[LocalCachePreload] Non-fatal preload warning: ${String(err)}`);
  }
}

function downloadFileWithRedirects(
  url: string,
  destPath: string,
  onProgress?: (pct: number) => void,
  redirectsLeft = 5
): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { timeout: 30000 }, (res) => {
      if (
        res.statusCode &&
        res.statusCode >= 300 &&
        res.statusCode < 400 &&
        res.headers.location
      ) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('Too many redirects'));
          return;
        }
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadFileWithRedirects(nextUrl, destPath, onProgress, redirectsLeft - 1).then(
          resolve,
          reject
        );
        return;
      }

      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }

      const total = parseInt(res.headers['content-length'] || '0', 10);
      let received = 0;
      const tmpPath = `${destPath}.part-${process.pid}`;
      const out = fs.createWriteStream(tmpPath);

      res.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (total > 0 && onProgress) {
          onProgress(Math.round((received / total) * 100));
        }
      });

      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          fs.renameSync(tmpPath, destPath);
          resolve();
        });
      });
      out.on('error', (err) => {
        fs.rmSync(tmpPath, { force: true });
        reject(err);
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Download timeout: ${url}`));
    });
    req.on('error', reject);
  });
}

function downloadViaCurl(
  url: string,
  destPath: string,
  onProgress?: (mbText: string) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tmpPath = `${destPath}.curl-${process.pid}`;
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const child = cp.spawn(
      curlBin,
      ['-fL', '--connect-timeout', '10', '--retry', '2', '-sS', '-o', tmpPath, url],
      { env: getEnrichedEnv(), stdio: ['ignore', 'ignore', 'pipe'] }
    );

    let stderrText = '';
    child.stderr.on('data', (d: Buffer) => {
      stderrText += d.toString('utf8');
    });

    const pollTimer = setInterval(() => {
      try {
        if (fs.existsSync(tmpPath)) {
          const sz = fs.statSync(tmpPath).size;
          if (sz > 0 && onProgress) {
            onProgress(`${(sz / 1024 / 1024).toFixed(1)} MB`);
          }
        }
      } catch {
        // Ignore transient stat race
      }
    }, 500);

    child.on('error', (err) => {
      clearInterval(pollTimer);
      fs.rmSync(tmpPath, { force: true });
      reject(err);
    });

    child.on('close', (code) => {
      clearInterval(pollTimer);
      if (code === 0 && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 5 * 1024 * 1024) {
        fs.renameSync(tmpPath, destPath);
        resolve();
      } else {
        fs.rmSync(tmpPath, { force: true });
        reject(new Error(stderrText.trim() || `curl exited with code ${code}`));
      }
    });
  });
}

async function ensureLocalRehTarball(
  prod: IdeProductInfo,
  serverArch: 'x64' | 'arm',
  log: vscode.OutputChannel,
  progress?: vscode.Progress<{ message?: string }>
): Promise<{ localTarPath: string; cacheFileName: string }> {
  const urls = buildRehDownloadUrls(prod, serverArch);
  const localCacheDir = path.join(getLocalCtrDir(), 'reh-cache');
  fs.mkdirSync(localCacheDir, { recursive: true, mode: 0o700 });
  const cacheFileName = `reh-${prod.ideVersion}-${prod.commit}-${serverArch}.tar.gz`;
  const localTarPath = path.join(localCacheDir, cacheFileName);

  if (fs.existsSync(localTarPath) && fs.statSync(localTarPath).size > 5 * 1024 * 1024) {
    log.appendLine(`[LocalCachePreload] Reusing local cached REH tarball: ${localTarPath}`);
    return { localTarPath, cacheFileName };
  }

  let downloaded = false;
  let lastErr: unknown;
  for (const url of urls) {
    try {
      log.appendLine(`[LocalCachePreload] Downloading ${url} -> ${localTarPath} via curl`);
      progress?.report({ message: '首次缓存 IDE Server 到本机（仅需一次，后续新机器 0 秒复用）...' });
      await downloadViaCurl(url, localTarPath, (mb) => {
        progress?.report({ message: `首次下载 IDE Server 到本机缓存 (${mb})...` });
      });
      downloaded = true;
      break;
    } catch (curlErr) {
      log.appendLine(`[LocalCachePreload] curl fallback on ${url}: ${String(curlErr)}`);
      try {
        await downloadFileWithRedirects(url, localTarPath, (pct) => {
          progress?.report({ message: `首次下载 IDE Server 到本机缓存 (${pct}%)...` });
        });
        downloaded = true;
        break;
      } catch (httpErr) {
        lastErr = httpErr;
        log.appendLine(`[LocalCachePreload] Mirror failed: ${String(httpErr)}`);
      }
    }
  }

  if (!downloaded) {
    throw new Error(`本机下载 IDE Server 失败: ${String(lastErr)}`);
  }
  return { localTarPath, cacheFileName };
}

export async function preloadIdeServerToHost(
  server: RemoteServerConfig,
  log: vscode.OutputChannel,
  progress?: vscode.Progress<{ message?: string }>
): Promise<void> {
  const prod = readIdeProductInfo();
  if (!prod) {
    throw new Error('当前不是 Antigravity IDE 环境，无法读取 product.json 的 REH Server 版本信息');
  }

  const relDir = `${prod.serverDataFolderName}/bin/${prod.ideVersion}-${prod.commit}`;
  const relBin = `${relDir}/bin/${prod.serverApplicationName}`;

  progress?.report({ message: `检查宿主机 ${server.label} 的 IDE Server 状态...` });
  const probeRes = await runSshCommand(
    server,
    `ARCH=$(uname -m | tr -d '\\r\\n'); [ -x ~/${relBin} ] && INST=yes || INST=no; echo "ARCH=$ARCH"; echo "INST=$INST"`,
    undefined,
    20000
  );
  if (probeRes.code !== 0) {
    throw new Error(`无法连接宿主机 ${server.label}: ${probeRes.stderr.trim()}`);
  }
  if (probeRes.stdout.includes('INST=yes')) {
    log.appendLine(`[LocalCachePreload] Host ${server.label} already has IDE Server installed.`);
    return;
  }

  const archMatch = probeRes.stdout.match(/ARCH=(\S+)/);
  const rawArch = archMatch?.[1] || 'x86_64';
  const serverArch: 'x64' | 'arm' = rawArch === 'aarch64' || rawArch === 'arm64' ? 'arm' : 'x64';

  const { localTarPath, cacheFileName } = await ensureLocalRehTarball(
    prod,
    serverArch,
    log,
    progress
  );
  const metaName = `reh-${prod.ideVersion}-${prod.commit}-${serverArch}.meta`;

  progress?.report({ message: `正在从本机缓存极速推送并解压 IDE Server 到 ${server.label}...` });
  const tarBuf = fs.readFileSync(localTarPath);
  const installHostScript = `
set -e
mkdir -p ~/.antigravity-ctr/cache
chmod 700 ~/.antigravity-ctr ~/.antigravity-ctr/cache
if [ ! -s ~/.antigravity-ctr/cache/${cacheFileName} ]; then
  cat > ~/.antigravity-ctr/cache/${cacheFileName}.tmp
  mv ~/.antigravity-ctr/cache/${cacheFileName}.tmp ~/.antigravity-ctr/cache/${cacheFileName}
fi
printf '%s\\n%s\\n%s\\n' '${relDir}' '${relBin}' '${serverArch}' > ~/.antigravity-ctr/cache/${metaName}
mkdir -p ~/${relDir}.tmp.$$
tar -xzf ~/.antigravity-ctr/cache/${cacheFileName} -C ~/${relDir}.tmp.$$
rm -rf ~/${relDir}
mv ~/${relDir}.tmp.$$ ~/${relDir}
`;
  const upRes = await runSshCommand(server, installHostScript, tarBuf, 180000);
  if (upRes.code !== 0) {
    throw new Error(`推送 IDE Server 到宿主机失败: ${upRes.stderr.trim()}`);
  }
  log.appendLine(`[LocalCachePreload] Installed IDE Server on host ${server.label}:~/${relDir}`);
}

export async function preloadIdeServerOffline(
  server: RemoteServerConfig,
  containerName: string,
  containerUser: string | undefined,
  log: vscode.OutputChannel,
  progress?: vscode.Progress<{ message?: string }>,
  knownServerArch?: 'x64' | 'arm',
  knownContainerHome?: string
): Promise<void> {
  validateContainerName(containerName);
  validateContainerUser(containerUser);

  const prod = readIdeProductInfo();
  if (!prod) {
    throw new Error('当前不是 Antigravity IDE 环境，无法读取 product.json 的 REH Server 版本信息');
  }

  let serverArch = knownServerArch;
  if (!serverArch) {
    const archRes = await runSshCommand(
      server,
      `export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"; DOCKER="docker"; docker ps >/dev/null 2>&1 || DOCKER="sudo -n docker"; $DOCKER exec '${containerName}' uname -m`,
      undefined,
      20000
    );
    if (archRes.code !== 0) {
      throw new Error(`无法检测容器架构: ${archRes.stderr.trim()}`);
    }
    const rawArch = archRes.stdout.trim();
    serverArch = rawArch === 'aarch64' || rawArch === 'arm64' ? 'arm' : 'x64';
  }

  const { localTarPath, cacheFileName } = await ensureLocalRehTarball(
    prod,
    serverArch,
    log,
    progress
  );

  const relDir = `${prod.serverDataFolderName}/bin/${prod.ideVersion}-${prod.commit}`;
  const relBin = `${relDir}/bin/${prod.serverApplicationName}`;
  const metaName = `reh-${prod.ideVersion}-${prod.commit}-${serverArch}.meta`;
  const uFlag = containerUser ? `-u '${containerUser}'` : '';
  const ctrHomeExpr = knownContainerHome ? knownContainerHome : '${HOME:-/root}';

  // Check if host already has this exact REH tarball cached!
  const hostHasTar = await runSshCommand(
    server,
    `[ -s ~/.antigravity-ctr/cache/${cacheFileName} ] && echo YES || echo NO`,
    undefined,
    15000
  );

  if (!hostHasTar.stdout.includes('YES')) {
    progress?.report({
      message: `正在从本机缓存极速同步 IDE Server 至 ${server.label} -> ${containerName}...`,
    });
    const tarBuf = fs.readFileSync(localTarPath);
    const singlePassUploadAndUnpack = `
set -e
export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
mkdir -p ~/.antigravity-ctr/cache
chmod 700 ~/.antigravity-ctr ~/.antigravity-ctr/cache
cat > ~/.antigravity-ctr/cache/${cacheFileName}.tmp
mv ~/.antigravity-ctr/cache/${cacheFileName}.tmp ~/.antigravity-ctr/cache/${cacheFileName}
printf '%s\\n%s\\n%s\\n' '${relDir}' '${relBin}' '${serverArch}' > ~/.antigravity-ctr/cache/${metaName}
if [ ! -x ~/${relBin} ]; then
  mkdir -p ~/${relDir}.tmp.$$
  tar -xzf ~/.antigravity-ctr/cache/${cacheFileName} -C ~/${relDir}.tmp.$$ && rm -rf ~/${relDir} && mv ~/${relDir}.tmp.$$ ~/${relDir} || rm -rf ~/${relDir}.tmp.$$
fi
DOCKER="docker"
docker ps >/dev/null 2>&1 || DOCKER="sudo -n docker"
$DOCKER exec -i ${uFlag} '${containerName}' sh -c '
  set -e
  TARGET="${ctrHomeExpr}/${relDir}"
  TMP_TARGET="\${TARGET}.tmp.$$"
  mkdir -p "$TMP_TARGET"
  tar -xzf - -C "$TMP_TARGET"
  rm -rf "$TARGET"
  mv "$TMP_TARGET" "$TARGET"
' < ~/.antigravity-ctr/cache/${cacheFileName}
`;
    const upRes = await runSshCommand(server, singlePassUploadAndUnpack, tarBuf, 180000);
    if (upRes.code !== 0) {
      throw new Error(`同步 IDE Server 到宿主机与容器失败: ${upRes.stderr.trim()}`);
    }
  } else {
    progress?.report({
      message: `宿主机已命中缓存，正在秒级解压 IDE Server 进容器 ${containerName}...`,
    });
    const unpackScript = `
set -e
export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
DOCKER="docker"
docker ps >/dev/null 2>&1 || DOCKER="sudo -n docker"
$DOCKER exec -i ${uFlag} '${containerName}' sh -c '
  set -e
  TARGET="${ctrHomeExpr}/${relDir}"
  TMP_TARGET="\${TARGET}.tmp.$$"
  mkdir -p "$TMP_TARGET"
  tar -xzf - -C "$TMP_TARGET"
  rm -rf "$TARGET"
  mv "$TMP_TARGET" "$TARGET"
' < ~/.antigravity-ctr/cache/${cacheFileName}
`;
    const unpackRes = await runSshCommand(server, unpackScript, undefined, 90000);
    if (unpackRes.code !== 0) {
      throw new Error(`解压 IDE Server 到容器失败: ${unpackRes.stderr.trim()}`);
    }
  }

  log.appendLine(
    `[LocalCachePreload] Successfully unpacked IDE Server into ${containerName}:${ctrHomeExpr}/${relDir}`
  );
}
