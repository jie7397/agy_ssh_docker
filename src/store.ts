import * as vscode from 'vscode';
import {
  buildContainerHostAlias,
  buildLegacyContainerHostAlias,
  findManagedDockerSshEntry,
} from './sshConfig';
import { ContainerPreference, RemoteServerConfig } from './types';

const SERVERS_KEY = 'agyRemoteDocker.servers.v1';
const CONTAINER_PREFS_KEY = 'agyRemoteDocker.containerPrefs.v1';

function normalizeFolderPath(folder: string): string {
  const trimmed = folder.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

export interface OpenedContainerRecord {
  containerName: string;
  folders: string[];
  pref: ContainerPreference;
}

export class ServerStore {
  constructor(private readonly context: vscode.ExtensionContext) {}

  public getServers(): RemoteServerConfig[] {
    return this.context.globalState.get<RemoteServerConfig[]>(SERVERS_KEY, []);
  }

  public async saveServers(servers: RemoteServerConfig[]): Promise<void> {
    await this.context.globalState.update(SERVERS_KEY, servers);
  }

  public async upsertServer(server: RemoteServerConfig): Promise<RemoteServerConfig> {
    const list = this.getServers();
    const idx = list.findIndex((s) => s.id === server.id);
    if (idx >= 0) {
      list[idx] = server;
    } else {
      list.push(server);
    }
    await this.saveServers(list);
    return server;
  }

  public async findOrAddSshAliasServer(alias: string): Promise<RemoteServerConfig> {
    const existing = this.getServers().find(
      (s) => s.mode === 'sshConfig' && s.sshHostAlias === alias
    );
    if (existing) {
      return existing;
    }
    const created: RemoteServerConfig = {
      id: `ssh:${alias}`,
      label: alias,
      mode: 'sshConfig',
      sshHostAlias: alias,
    };
    return this.upsertServer(created);
  }

  public async findOrAddDirectServer(params: {
    host: string;
    user: string;
    port: number;
    identityFile?: string;
    proxyJump?: string;
    label?: string;
  }): Promise<RemoteServerConfig> {
    const id = `direct:${params.user}@${params.host}:${params.port}`;
    const existing = this.getServers().find((s) => s.id === id);
    const server: RemoteServerConfig = {
      id,
      label:
        params.label ||
        existing?.label ||
        `${params.user}@${params.host}${params.port !== 22 ? ':' + params.port : ''}`,
      mode: 'direct',
      host: params.host,
      user: params.user,
      port: params.port,
      identityFile: params.identityFile || existing?.identityFile,
      proxyJump: params.proxyJump || existing?.proxyJump,
    };
    return this.upsertServer(server);
  }

  public async removeServer(id: string): Promise<void> {
    const next = this.getServers().filter((s) => s.id !== id);
    await this.saveServers(next);
  }

  private getAllContainerPrefs(): Record<string, ContainerPreference> {
    return this.context.globalState.get<Record<string, ContainerPreference>>(
      CONTAINER_PREFS_KEY,
      {}
    );
  }

  public getContainerPref(serverId: string, containerName: string): ContainerPreference {
    const all = this.getAllContainerPrefs();
    return all[`${serverId}::${containerName}`] || {};
  }

  public async setContainerPref(
    serverId: string,
    containerName: string,
    patch: Partial<ContainerPreference>
  ): Promise<void> {
    const all = { ...this.getAllContainerPrefs() };
    const key = `${serverId}::${containerName}`;
    all[key] = { ...(all[key] || {}), ...patch };
    await this.context.globalState.update(CONTAINER_PREFS_KEY, all);
  }

  public getOpenedFolders(serverId: string, containerName: string): string[] {
    const pref = this.getContainerPref(serverId, containerName);
    if (Array.isArray(pref.openedFolders)) {
      return Array.from(
        new Set(pref.openedFolders.map(normalizeFolderPath).filter(Boolean))
      );
    }
    if (pref.lastFolder) {
      const norm = normalizeFolderPath(pref.lastFolder);
      return norm ? [norm] : [];
    }
    return [];
  }

  public getOpenedContainersForServer(serverId: string): OpenedContainerRecord[] {
    const all = this.getAllContainerPrefs();
    const prefix = `${serverId}::`;
    const records: OpenedContainerRecord[] = [];

    for (const [key, pref] of Object.entries(all)) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      const containerName = key.slice(prefix.length);
      if (!containerName) {
        continue;
      }
      const folders = this.getOpenedFolders(serverId, containerName);
      if (folders.length > 0) {
        records.push({ containerName, folders, pref });
      }
    }

    records.sort((a, b) => a.containerName.localeCompare(b.containerName));
    return records;
  }

  public async recordOpenedFolder(
    serverId: string,
    containerName: string,
    folder: string,
    sshAlias?: string
  ): Promise<void> {
    const norm = normalizeFolderPath(folder);
    if (!norm) {
      return;
    }
    const existing = this.getOpenedFolders(serverId, containerName);
    const nextFolders = [norm, ...existing.filter((f) => f !== norm)];
    await this.setContainerPref(serverId, containerName, {
      lastFolder: norm,
      openedFolders: nextFolders,
      ...(sshAlias ? { sshAlias } : {}),
    });
  }

  public async removeOpenedContainer(
    serverId: string,
    containerName: string
  ): Promise<void> {
    await this.setContainerPref(serverId, containerName, {
      openedFolders: [],
      lastFolder: undefined,
    });
  }

  public resolveContainerBySshAlias(
    sshAlias: string
  ): { server: RemoteServerConfig; containerName: string; containerUser?: string } | undefined {
    const servers = this.getServers();
    const managed = findManagedDockerSshEntry(sshAlias, servers);
    if (managed) {
      return {
        server: managed.server,
        containerName: managed.containerName,
        containerUser: managed.containerUser,
      };
    }

    const serverById = new Map(servers.map((s) => [s.id, s]));
    const all = this.getAllContainerPrefs();

    for (const [key, pref] of Object.entries(all)) {
      const sepIdx = key.indexOf('::');
      if (sepIdx <= 0) {
        continue;
      }
      const serverId = key.slice(0, sepIdx);
      const containerName = key.slice(sepIdx + 2);
      const srv = serverById.get(serverId);
      if (!srv || !containerName) {
        continue;
      }
      if (
        pref.sshAlias === sshAlias ||
        buildContainerHostAlias(srv, containerName, pref.containerUser) === sshAlias ||
        buildLegacyContainerHostAlias(srv, containerName) === sshAlias
      ) {
        return {
          server: srv,
          containerName,
          containerUser: pref.containerUser,
        };
      }
    }

    return undefined;
  }
}
