import * as os from 'os';
import * as vscode from 'vscode';
import {
  controlRemoteContainer,
  listRemoteContainers,
  preloadIdeServerOffline,
  preloadIdeServerToHost,
  prepareRemoteContainer,
} from './remoteBootstrap';
import {
  decodeAntigravitySshAuthority,
  encodeAntigravitySshAuthority,
  findManagedDockerSshEntry,
  getSshConfigUserForAlias,
  isManagedDockerHostAlias,
  listManagedDockerSshEntries,
  listSshConfigHosts,
  migrateLegacyManagedSshEntries,
  removeContainerSshEntry,
  upsertContainerSshEntry,
} from './sshConfig';
import { ServerStore } from './store';
import { ContainerSummary, RemoteServerConfig } from './types';

interface SshExplorerHostItem {
  hostname?: string;
}

function parseUserHostPort(raw: string): {
  user?: string;
  host: string;
  port?: number;
} {
  let input = raw.trim().replace(/^ssh:\/\//i, '');
  let user: string | undefined;
  let port: number | undefined;

  const atIdx = input.lastIndexOf('@');
  if (atIdx > 0) {
    user = input.slice(0, atIdx).trim();
    input = input.slice(atIdx + 1).trim();
  }

  // Handle host:port (excluding unbracketed IPv6)
  const colonMatch = input.match(/^([^:]+):(\d+)$/);
  if (colonMatch) {
    input = colonMatch[1].trim();
    port = parseInt(colonMatch[2], 10);
  }

  return { user, host: input, port };
}

async function refreshBuiltInSshExplorer(): Promise<void> {
  try {
    await vscode.commands.executeCommand('antigravity-remote-openssh.explorer.refresh');
  } catch {
    // Ignore if SSH (Antigravity) view has not been opened/activated yet
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Remote Docker (Antigravity)');
  const store = new ServerStore(context);
  context.subscriptions.push(log);

  // Migrate any legacy `agy-ctr-...` blocks in ~/.ssh/agy-docker.conf to clean `docker.<host>.<container>` names
  void (async () => {
    try {
      const migrated = await migrateLegacyManagedSshEntries(store.getServers());
      if (migrated) {
        await refreshBuiltInSshExplorer();
      }
    } catch (err) {
      log.appendLine(`[Migrate] Warning: ${String(err)}`);
    }
  })();

  // Automatically record folders opened inside a managed Docker SSH session
  async function syncCurrentWorkspaceFolders(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return;
    }
    for (const wf of folders) {
      if (wf.uri.scheme !== 'vscode-remote' || !wf.uri.path) {
        continue;
      }
      const sshAlias = decodeAntigravitySshAuthority(wf.uri.authority || '');
      if (!sshAlias || !isManagedDockerHostAlias(sshAlias)) {
        continue;
      }
      const resolved = store.resolveContainerBySshAlias(sshAlias);
      if (resolved) {
        await store.upsertServer(resolved.server);
        await store.recordOpenedFolder(
          resolved.server.id,
          resolved.containerName,
          wf.uri.path,
          sshAlias
        );
      }
    }
  }

  void syncCurrentWorkspaceFolders();
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void syncCurrentWorkspaceFolders();
    })
  );

  // Optional bottom-left quick trigger status bar item
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  statusBar.text = '$(vm-connect) Docker Connect';
  statusBar.tooltip = '一键免 sshd 连接远程 Docker 容器（连接后直接显示在 SSH (Antigravity) 列表中）';
  statusBar.command = 'agyRemoteDocker.quickConnect';

  const updateStatusBarVisibility = () => {
    const show = vscode.workspace
      .getConfiguration('agyRemoteDocker')
      .get<boolean>('showStatusBarButton', true);
    if (show) {
      statusBar.show();
    } else {
      statusBar.hide();
    }
  };
  updateStatusBarVisibility();
  context.subscriptions.push(
    statusBar,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agyRemoteDocker.showStatusBarButton')) {
        updateStatusBarVisibility();
      }
    })
  );

  function getTransientSshAliasServer(alias: string): RemoteServerConfig {
    const existing = store
      .getServers()
      .find((s) => s.mode === 'sshConfig' && s.sshHostAlias === alias);
    if (existing) {
      return existing;
    }
    return {
      id: `ssh:${alias}`,
      label: alias,
      mode: 'sshConfig',
      sshHostAlias: alias,
    };
  }

  async function resolveDirectServerInput(rawInput: string): Promise<RemoteServerConfig | undefined> {
    const parsed = parseUserHostPort(rawInput);
    if (!parsed.host) {
      return undefined;
    }

    const user =
      parsed.user ||
      (await vscode.window.showInputBox({
        title: `输入 ${parsed.host} 的 SSH 用户名`,
        value: 'root',
        placeHolder: '例如 root 或 ubuntu',
        ignoreFocusOut: false,
        validateInput: (v) => (!v.trim() ? '用户名不能为空' : undefined),
      }));
    if (!user) {
      return undefined;
    }

    const port = parsed.port || 22;
    const id = `direct:${user.trim()}@${parsed.host}:${port}`;
    const existing = store.getServers().find((s) => s.id === id);
    if (existing) {
      return existing;
    }
    return {
      id,
      label: `${user.trim()}@${parsed.host}${port !== 22 ? ':' + port : ''}`,
      mode: 'direct',
      host: parsed.host,
      user: user.trim(),
      port,
    };
  }

  async function promptSelectServer(): Promise<RemoteServerConfig | undefined> {
    const saved = store.getServers();
    const sshHosts = listSshConfigHosts();
    const sshHostByAlias = new Map(sshHosts.map((h) => [h.alias, h]));
    const addedAliases = new Set<string>();

    type PickOption = vscode.QuickPickItem & {
      kindTag: 'manualIp' | 'saved' | 'sshAlias' | 'directTyped';
      server?: RemoteServerConfig;
      alias?: string;
      typedRaw?: string;
    };

    const formatSshConfigDesc = (alias: string): string => {
      const h = sshHostByAlias.get(alias);
      if (!h) {
        return '来自 ~/.ssh/config';
      }
      const detailParts = [h.user, h.hostName, h.port ? `port ${h.port}` : ''].filter(Boolean);
      return `来自 ~/.ssh/config${detailParts.length ? ' · ' + detailParts.join(' @ ') : ''}`;
    };

    const baseItems: PickOption[] = [];

    // Recently connected servers first — keep the EXACT same $(key) icon and description format!
    for (const s of saved) {
      if (s.mode === 'sshConfig' && s.sshHostAlias) {
        if (!sshHostByAlias.has(s.sshHostAlias) || addedAliases.has(s.sshHostAlias)) {
          continue;
        }
        addedAliases.add(s.sshHostAlias);
        baseItems.push({
          label: `$(key) ${s.sshHostAlias}`,
          description: formatSshConfigDesc(s.sshHostAlias),
          kindTag: 'saved',
          server: s,
          alias: s.sshHostAlias,
        });
      } else if (s.mode === 'direct' && s.host) {
        const detailParts = [s.user || 'root', s.host, `port ${s.port || 22}`];
        baseItems.push({
          label: `$(key) ${s.label}`,
          description: detailParts.join(' @ '),
          kindTag: 'saved',
          server: s,
        });
      }
    }

    for (const h of sshHosts) {
      if (addedAliases.has(h.alias)) {
        continue;
      }
      addedAliases.add(h.alias);
      baseItems.push({
        label: `$(key) ${h.alias}`,
        description: formatSshConfigDesc(h.alias),
        kindTag: 'sshAlias',
        alias: h.alias,
      });
    }

    const manualItem: PickOption = {
      label: '$(edit) 手动输入服务器 IP 和用户名...',
      description: '如 root@10.x.x.x 或 192.168.1.10',
      kindTag: 'manualIp',
    };

    const picked = await new Promise<PickOption | string | undefined>((resolve) => {
      const qp = vscode.window.createQuickPick<PickOption>();
      (qp as vscode.QuickPick<PickOption> & { sortByLabel?: boolean }).sortByLabel = false;
      qp.title = '第 1/2 步：选择或输入远程 Docker 宿主机';
      qp.placeholder = '点选列表或者输入 user@ip';
      qp.ignoreFocusOut = false;
      qp.matchOnDescription = true;

      let settled = false;

      const refreshItems = (typed: string) => {
        const trimmed = typed.trim();
        if (!trimmed) {
          qp.items = [...baseItems, manualItem];
          if (baseItems.length > 0) {
            qp.activeItems = [baseItems[0]];
          }
          return;
        }

        const exactExists = baseItems.some(
          (item) =>
            item.alias?.toLowerCase() === trimmed.toLowerCase() ||
            item.server?.label.toLowerCase() === trimmed.toLowerCase()
        );
        if (exactExists) {
          qp.items = [...baseItems, manualItem];
        } else {
          const directItem: PickOption = {
            label: `$(key) 连接 ${trimmed}`,
            description: '按回车直接连接该主机',
            kindTag: 'directTyped',
            typedRaw: trimmed,
            alwaysShow: true,
          };
          qp.items = [directItem, ...baseItems, manualItem];
        }
      };

      refreshItems('');
      qp.onDidChangeValue((val) => refreshItems(val));

      qp.onDidAccept(() => {
        if (settled) {
          return;
        }
        const active = qp.selectedItems[0] || qp.activeItems[0];
        if (active) {
          settled = true;
          qp.hide();
          resolve(active);
          return;
        }
        const raw = qp.value.trim();
        if (raw) {
          settled = true;
          qp.hide();
          resolve(raw);
        }
      });

      qp.onDidHide(() => {
        qp.dispose();
        if (!settled) {
          settled = true;
          resolve(undefined);
        }
      });

      qp.show();
    });

    if (!picked) {
      return undefined;
    }

    if (typeof picked === 'string') {
      const matchedAlias = sshHosts.find(
        (h) => h.alias.toLowerCase() === picked.toLowerCase()
      );
      if (matchedAlias) {
        return getTransientSshAliasServer(matchedAlias.alias);
      }
      return resolveDirectServerInput(picked);
    }

    if (picked.kindTag === 'saved' && picked.server) {
      return picked.server;
    }

    if (picked.kindTag === 'sshAlias' && picked.alias) {
      return getTransientSshAliasServer(picked.alias);
    }

    if (picked.kindTag === 'directTyped' && picked.typedRaw) {
      return resolveDirectServerInput(picked.typedRaw);
    }

    const rawHost = await vscode.window.showInputBox({
      title: '输入服务器 IP 或 user@ip[:port]',
      prompt: '支持直接填 IP（如 192.168.1.10）或简写（如 root@192.168.1.10:22）',
      placeHolder: 'user@ip（例如 root@192.168.1.10）',
      ignoreFocusOut: false,
      validateInput: (v) => (!v.trim() ? '请输入服务器 IP 或域名' : undefined),
    });
    if (!rawHost) {
      return undefined;
    }

    return resolveDirectServerInput(rawHost);
  }

  async function pickContainerOnServer(
    server: RemoteServerConfig
  ): Promise<string | undefined> {
    type CtrPick = vscode.QuickPickItem & {
      containerName?: string;
      manualPrompt?: boolean;
      retryLoad?: boolean;
      loadingPlaceholder?: boolean;
    };

    const preferredUser = (
      server.user ||
      (server.mode === 'sshConfig' ? getSshConfigUserForAlias(server.sshHostAlias) : undefined) ||
      os.userInfo().username ||
      ''
    ).toLowerCase();

    const manualFallbackItem: CtrPick = {
      label: '$(edit) 手动输入 Docker 容器名称...',
      description: '或者直接在上方输入框打字后按回车即可连接',
      manualPrompt: true,
    };

    const refreshButton: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon('refresh'),
      tooltip: '刷新 Docker 容器列表',
    };

    function buildGroupedContainerItems(containers: ContainerSummary[]): {
      groupedItems: CtrPick[];
      selectableItems: CtrPick[];
    } {
      const openedMap = new Map(
        store
          .getOpenedContainersForServer(server.id)
          .map((r) => [r.containerName, r.folders])
      );

      const toPickItem = (c: ContainerSummary): CtrPick => {
        const openedFolders = openedMap.get(c.name);
        const openedHint =
          openedFolders && openedFolders.length > 0
            ? ` · 最近目录: ${openedFolders[0]}`
            : '';
        return {
          label: `${c.state === 'running' ? '$(vm-running)' : '$(primitive-square)'} ${c.name}`,
          description: c.state === 'running' ? c.image : `[${c.state}] ${c.image}`,
          detail: `${c.status} (${c.id})${openedHint}`,
          containerName: c.name,
        };
      };

      const recentList: ContainerSummary[] = [];
      const myList: ContainerSummary[] = [];
      const runningList: ContainerSummary[] = [];
      const stoppedList: ContainerSummary[] = [];

      for (const c of containers) {
        if (openedMap.has(c.name)) {
          recentList.push(c);
        } else if (preferredUser && c.name.toLowerCase().includes(preferredUser)) {
          myList.push(c);
        } else if (c.state === 'running') {
          runningList.push(c);
        } else {
          stoppedList.push(c);
        }
      }

      const groupedItems: CtrPick[] = [];
      const selectableItems: CtrPick[] = [];

      const pushSection = (title: string, list: ContainerSummary[]) => {
        if (list.length === 0) {
          return;
        }
        groupedItems.push({
          label: `${title} (${list.length})`,
          kind: vscode.QuickPickItemKind.Separator,
        });
        for (const c of list) {
          const item = toPickItem(c);
          groupedItems.push(item);
          selectableItems.push(item);
        }
      };

      pushSection('最近打开', recentList);
      pushSection(preferredUser ? `我的容器 (${preferredUser})` : '我的容器', myList);
      pushSection('运行中的容器', runningList);
      pushSection('已停止 / 其他容器', stoppedList);

      return { groupedItems, selectableItems };
    }

    const selected = await new Promise<CtrPick | string | undefined>((resolve) => {
      const qp = vscode.window.createQuickPick<CtrPick>();
      (qp as vscode.QuickPick<CtrPick> & { sortByLabel?: boolean }).sortByLabel = false;
      qp.title = `选择或直接输入 ${server.label} 上的 Docker 容器`;
      qp.placeholder = '点击列表中的容器，或直接输入容器名（如 my_dev_ctr）按回车直连';
      qp.ignoreFocusOut = false;
      qp.matchOnDescription = true;
      qp.matchOnDetail = true;
      qp.buttons = [refreshButton];

      let groupedBaseItems: CtrPick[] = [];
      let flatSelectableItems: CtrPick[] = [];
      let isLoading = true;
      let loadError: string | undefined;
      let loadSeq = 0;
      let settled = false;

      const refreshItems = (typed: string) => {
        const trimmed = typed.trim();
        const statusItems: CtrPick[] = [];

        if (isLoading) {
          statusItems.push({
            label: `$(sync~spin) 正在获取 ${server.label} 上的所有 Docker 容器...`,
            description: '如弹出 Relay 指纹/扫码认证请完成确认',
            alwaysShow: true,
            loadingPlaceholder: true,
          });
        } else if (loadError) {
          statusItems.push({
            label: '$(refresh) 获取容器列表失败，点击此处重新加载',
            description: server.label,
            detail: loadError,
            alwaysShow: true,
            retryLoad: true,
          });
        } else if (flatSelectableItems.length === 0) {
          statusItems.push({
            label: `$(info) ${server.label} 上暂未发现任何 Docker 容器（点击可刷新）`,
            description: 'docker ps -a 返回为空',
            alwaysShow: true,
            retryLoad: true,
          });
        }

        const manualSection: CtrPick[] = [
          { label: '其他操作', kind: vscode.QuickPickItemKind.Separator },
          manualFallbackItem,
        ];

        if (!trimmed) {
          qp.items = [...statusItems, ...groupedBaseItems, ...manualSection];
          if (!isLoading && flatSelectableItems.length > 0) {
            qp.activeItems = [flatSelectableItems[0]];
          }
          return;
        }

        const exactExists = flatSelectableItems.some(
          (item) => item.containerName?.toLowerCase() === trimmed.toLowerCase()
        );
        if (exactExists) {
          qp.items = [...statusItems, ...groupedBaseItems, ...manualSection];
        } else {
          const directItem: CtrPick = {
            label: `$(plug) 直接连接容器: ${trimmed}`,
            description: '按回车直接连接该容器',
            containerName: trimmed,
            alwaysShow: true,
          };
          qp.items = [directItem, ...statusItems, ...groupedBaseItems, ...manualSection];
        }
      };

      const triggerLoad = async () => {
        const seq = ++loadSeq;
        isLoading = true;
        loadError = undefined;
        qp.busy = true;
        qp.title = `正在获取 ${server.label} 上的 Docker 容器列表...`;
        refreshItems(qp.value);

        try {
          const containers = await listRemoteContainers(server);
          if (settled || seq !== loadSeq) {
            return;
          }
          const built = buildGroupedContainerItems(containers);
          groupedBaseItems = built.groupedItems;
          flatSelectableItems = built.selectableItems;
          isLoading = false;
          loadError = undefined;
          qp.busy = false;
          qp.title = `选择或直接输入 ${server.label} 上的 Docker 容器（共 ${containers.length} 个）`;
          refreshItems(qp.value);
        } catch (err) {
          if (settled || seq !== loadSeq) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          log.appendLine(`[QuickConnect] docker ps warning on ${server.label}: ${msg}`);
          groupedBaseItems = [];
          flatSelectableItems = [];
          isLoading = false;
          loadError = msg;
          qp.busy = false;
          qp.title = `选择或直接输入 ${server.label} 上的 Docker 容器（加载失败，可点右上角刷新）`;
          refreshItems(qp.value);
        }
      };

      qp.onDidChangeValue((val) => refreshItems(val));
      qp.onDidTriggerButton((btn) => {
        if (btn === refreshButton) {
          void triggerLoad();
        }
      });

      qp.onDidAccept(() => {
        if (settled) {
          return;
        }
        const active = qp.selectedItems[0] || qp.activeItems[0];
        if (active) {
          if (active.loadingPlaceholder) {
            const rawWhileLoading = qp.value.trim();
            if (rawWhileLoading) {
              settled = true;
              qp.hide();
              resolve(rawWhileLoading);
            }
            return;
          }
          if (active.retryLoad) {
            void triggerLoad();
            return;
          }
          settled = true;
          qp.hide();
          resolve(active);
          return;
        }
        const raw = qp.value.trim();
        if (raw) {
          settled = true;
          qp.hide();
          resolve(raw);
        }
      });

      qp.onDidHide(() => {
        qp.dispose();
        if (!settled) {
          settled = true;
          resolve(undefined);
        }
      });

      qp.show();
      void triggerLoad();
    });

    if (!selected) {
      return undefined;
    }

    if (typeof selected === 'string') {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(selected)) {
        vscode.window.showErrorMessage(`非法容器名: "${selected}"`);
        return undefined;
      }
      return selected;
    }

    if (selected.manualPrompt) {
      const typed = await vscode.window.showInputBox({
        title: `输入 ${server.label} 上的 Docker 容器名`,
        placeHolder: '例如 my_dev_ctr',
        ignoreFocusOut: false,
        validateInput: (v) =>
          !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v.trim())
            ? '请输入合法的 Docker 容器名或容器 ID'
            : undefined,
      });
      return typed?.trim();
    }

    return selected.containerName;
  }

  async function connectToContainer(options: {
    server: RemoteServerConfig;
    containerName: string;
    forceNewWindow: boolean;
    askCustomFolder?: boolean;
    targetFolderOverride?: string;
  }): Promise<void> {
    const {
      server,
      containerName,
      forceNewWindow,
      askCustomFolder,
      targetFolderOverride,
    } = options;
    const pref = store.getContainerPref(server.id, containerName);

    try {
      const { alias, targetFolder } = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Remote Docker: 正在连接 ${containerName} @ ${server.label}`,
          cancellable: false,
        },
        async (progress) => {
          const info = await prepareRemoteContainer(
            context,
            server,
            containerName,
            pref.containerUser,
            log,
            progress
          );

          progress.report({ message: '正在同步至 SSH (Antigravity) 列表...' });
          const sshAlias = await upsertContainerSshEntry(
            server,
            containerName,
            pref.containerUser
          );

          let folder =
            targetFolderOverride ||
            pref.lastFolder ||
            info.workdir ||
            info.home ||
            '/root';
          if (askCustomFolder) {
            const inputFolder = await vscode.window.showInputBox({
              title: `输入容器 ${containerName} 内要打开的工作目录`,
              value: folder,
              placeHolder: '/workspace 或 /root',
              ignoreFocusOut: false,
              validateInput: (v) =>
                !v.trim().startsWith('/') ? '请输入以 / 开头的容器内绝对路径' : undefined,
            });
            if (!inputFolder) {
              throw new Error('已取消选择目录');
            }
            folder = inputFolder.trim();
          }

          await store.upsertServer(server);
          await store.recordOpenedFolder(server.id, containerName, folder, sshAlias);
          return { alias: sshAlias, targetFolder: folder };
        }
      );

      await refreshBuiltInSshExplorer();

      // Use Antigravity Remote - SSH's exact hex JSON authority format so the folder
      // appears directly under `docker.<server>.<container>` inside `SSH (Antigravity)`!
      const remoteUri = vscode.Uri.from({
        scheme: 'vscode-remote',
        authority: encodeAntigravitySshAuthority(alias),
        path: targetFolder,
      });

      log.appendLine(
        `[Connect] Opening ${alias}:${targetFolder} -> ${remoteUri.toString()} (newWindow=${forceNewWindow})`
      );
      await vscode.commands.executeCommand('vscode.openFolder', remoteUri, {
        forceNewWindow,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('已取消')) {
        return;
      }
      log.appendLine(`[Connect Error] ${msg}`);
      const act = await vscode.window.showErrorMessage(
        `连接容器 ${containerName} 失败: ${msg}`,
        '查看日志'
      );
      if (act === '查看日志') {
        log.show();
      }
    }
  }

  async function pickManagedDockerEntry() {
    const entries = listManagedDockerSshEntries(store.getServers());
    if (entries.length === 0) {
      vscode.window.showInformationMessage('当前 SSH (Antigravity) 中还没有已连接的 Docker 容器记录。');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      entries.map((e) => ({
        label: `$(vm) ${e.alias}`,
        description: `${e.containerName} @ ${e.server.label}`,
        entry: e,
      })),
      {
        title: '选择要管理的远程 Docker 容器',
        ignoreFocusOut: false,
      }
    );
    return picked?.entry;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('agyRemoteDocker.showLog', () => log.show()),

    vscode.commands.registerCommand('agyRemoteDocker.quickConnect', async () => {
      const server = await promptSelectServer();
      if (!server) {
        return;
      }
      const containerName = await pickContainerOnServer(server);
      if (!containerName) {
        return;
      }
      await connectToContainer({
        server,
        containerName,
        forceNewWindow: true,
      });
    }),

    // Triggered by right-clicking any host row in `SSH (Antigravity)`:
    // - If it's a normal SSH host (e.g. `dev_host`), directly picks a Docker container on `dev_host`!
    // - If it's already a `docker.<host>.<container>` item, prompts to open a specific folder in that container!
    vscode.commands.registerCommand(
      'agyRemoteDocker.connectFromSshExplorer',
      async (item?: SshExplorerHostItem) => {
        const hostname = item?.hostname?.trim();
        if (!hostname) {
          await vscode.commands.executeCommand('agyRemoteDocker.quickConnect');
          return;
        }

        const managed = findManagedDockerSshEntry(hostname, store.getServers());
        if (managed) {
          await connectToContainer({
            server: managed.server,
            containerName: managed.containerName,
            forceNewWindow: true,
            askCustomFolder: true,
          });
          return;
        }

        // Regular SSH host in `SSH (Antigravity)` -> list Docker containers on this host!
        const server = getTransientSshAliasServer(hostname);
        const containerName = await pickContainerOnServer(server);
        if (!containerName) {
          return;
        }
        await connectToContainer({
          server,
          containerName,
          forceNewWindow: true,
        });
      }
    ),

    // Triggered by right-clicking a `docker.<host>.<container>` row in `SSH (Antigravity)` (or via Command Palette)
    vscode.commands.registerCommand(
      'agyRemoteDocker.manageFromSshExplorer',
      async (item?: SshExplorerHostItem) => {
        const hostname = item?.hostname?.trim();
        let entry = hostname
          ? findManagedDockerSshEntry(hostname, store.getServers())
          : undefined;

        if (!entry && hostname && !isManagedDockerHostAlias(hostname)) {
          // User right-clicked a regular SSH server -> offer fast local-cache host connect OR Docker container connect!
          const server = getTransientSshAliasServer(hostname);
          const hostAct = await vscode.window.showQuickPick<
            vscode.QuickPickItem & { id: 'fastHost' | 'pickDocker' }
          >(
            [
              {
                id: 'pickDocker',
                label: `$(vm-connect) 连接 ${hostname} 上的 Docker 容器...`,
                description: '自动使用本机 REH 缓存极速预装 IDE Server',
              },
              {
                id: 'fastHost',
                label: `$(rocket) 使用本机缓存极速预装并连接宿主机 ${hostname}`,
                description: '避免新机器直连 Google 慢速下载 IDE Server',
              },
            ],
            {
              title: `远程主机操作: ${hostname}`,
              ignoreFocusOut: false,
            }
          );
          if (!hostAct) {
            return;
          }
          if (hostAct.id === 'pickDocker') {
            const containerName = await pickContainerOnServer(server);
            if (containerName) {
              await connectToContainer({ server, containerName, forceNewWindow: true });
            }
          } else {
            try {
              await vscode.window.withProgress(
                {
                  location: vscode.ProgressLocation.Notification,
                  title: `极速预装 IDE Server -> ${hostname}`,
                },
                (progress) => preloadIdeServerToHost(server, log, progress)
              );
              await vscode.commands.executeCommand('vscode.newWindow', {
                remoteAuthority: encodeAntigravitySshAuthority(hostname),
                reuseWindow: false,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              log.appendLine(`[HostPreload Error] ${msg}`);
              vscode.window.showErrorMessage(`预装宿主机 IDE Server 失败: ${msg}`);
            }
          }
          return;
        }

        if (!entry) {
          entry = await pickManagedDockerEntry();
        }
        if (!entry) {
          return;
        }

        type ActionId = 'openFolder' | 'restart' | 'start' | 'preload' | 'remove';
        const action = await vscode.window.showQuickPick<
          vscode.QuickPickItem & { id: ActionId }
        >(
          [
            {
              id: 'openFolder',
              label: '$(folder-opened) 打开容器内指定文件夹...',
              description: `${entry.containerName} @ ${entry.server.label}`,
            },
            {
              id: 'restart',
              label: '$(debug-restart) 重启该 Docker 容器 (docker restart)',
              description: entry.containerName,
            },
            {
              id: 'start',
              label: '$(play) 启动该 Docker 容器 (docker start)',
              description: entry.containerName,
            },
            {
              id: 'preload',
              label: '$(cloud-upload) 离线预装 Antigravity IDE Server',
              description: '容器无外网时由本机代下载并缓存至宿主机',
            },
            {
              id: 'remove',
              label: '$(trash) 从 SSH (Antigravity) 列表中移除该容器',
              description: `移除 ${entry.alias}（不影响远程正在运行的容器）`,
            },
          ],
          {
            title: `管理远程容器: ${entry.alias}`,
            ignoreFocusOut: false,
          }
        );

        if (!action) {
          return;
        }

        if (action.id === 'openFolder') {
          await connectToContainer({
            server: entry.server,
            containerName: entry.containerName,
            forceNewWindow: true,
            askCustomFolder: true,
          });
        } else if (action.id === 'restart' || action.id === 'start') {
          try {
            await controlRemoteContainer(entry.server, entry.containerName, action.id);
            vscode.window.showInformationMessage(
              `已${action.id === 'restart' ? '重启' : '启动'}容器 ${entry.containerName}`
            );
          } catch (err) {
            vscode.window.showErrorMessage(`操作容器失败: ${String(err)}`);
          }
        } else if (action.id === 'preload') {
          try {
            await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: `离线预装 IDE Server -> ${entry.containerName}`,
              },
              (progress) =>
                preloadIdeServerOffline(
                  entry!.server,
                  entry!.containerName,
                  entry!.containerUser,
                  log,
                  progress
                )
            );
            vscode.window.showInformationMessage(
              `已将当前版本 Antigravity IDE Server 离线预装进容器 ${entry.containerName}！`
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.appendLine(`[Preload Error] ${msg}`);
            vscode.window.showErrorMessage(`离线预装失败: ${msg}`);
          }
        } else if (action.id === 'remove') {
          removeContainerSshEntry(entry.alias);
          await store.removeOpenedContainer(entry.server.id, entry.containerName);
          await refreshBuiltInSshExplorer();
          vscode.window.showInformationMessage(`已从 SSH 列表中移除 ${entry.alias}`);
        }
      }
    )
  );
}

export function deactivate(): void {}
