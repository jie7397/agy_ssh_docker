export type ServerMode = 'sshConfig' | 'direct';

export interface RemoteServerConfig {
  id: string;
  label: string;
  mode: ServerMode;
  /** Used when mode === 'sshConfig' (reuses ~/.ssh/config Host alias, ProxyCommand, relay-cli, ControlMaster, etc.) */
  sshHostAlias?: string;
  /** Used when mode === 'direct' */
  host?: string;
  port?: number;
  user?: string;
  identityFile?: string;
  proxyJump?: string;
}

export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  status: string;
  state: string;
}

export interface ContainerInspectInfo {
  version: string;
  os: string;
  arch: string;
  uid: number;
  user: string;
  home: string;
  shell: string;
  workdir: string;
  dataDir: string;
}

export interface ContainerPreference {
  lastFolder?: string;
  /** Folder paths opened in this container (most recent first). */
  openedFolders?: string[];
  containerUser?: string;
  sshAlias?: string;
}
