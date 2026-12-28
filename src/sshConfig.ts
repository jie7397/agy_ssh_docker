import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { RemoteServerConfig } from './types';

const execFileAsync = promisify(cp.execFile);

const EXTRA_POSIX_PATHS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

export function getEnrichedPath(): string {
  const cur = process.env.PATH || '';
  if (process.platform === 'win32') {
    return cur;
  }
  const homeBinPaths = [
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), 'bin'),
  ];
  const parts = cur.split(':').filter(Boolean);
  for (const p of [...homeBinPaths, ...EXTRA_POSIX_PATHS]) {
    if (!parts.includes(p)) {
      parts.push(p);
    }
  }
  return parts.join(':');
}

export function getEnrichedEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: getEnrichedPath(),
  };
}

export function expandTilde(filePath: string): string {
  if (!filePath) {
    return filePath;
  }
  if (filePath === '~') {
    return os.homedir();
  }
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function getSshExecutable(): string {
  const configured = vscode.workspace
    .getConfiguration('remote.antigravitySSH')
    .get<string>('path', '')
    .trim();
  if (configured) {
    return expandTilde(configured);
  }
  return process.platform === 'win32' ? 'ssh.exe' : 'ssh';
}

export function getPrimarySshConfigPaths(): string[] {
  const defaultPath = path.join(os.homedir(), '.ssh', 'config');
  const configured = vscode.workspace
    .getConfiguration('remote.antigravitySSH')
    .get<string>('configFile', '')
    .trim();
  if (configured) {
    const resolved = expandTilde(configured);
    if (resolved !== defaultPath) {
      return [resolved, defaultPath];
    }
  }
  return [defaultPath];
}

export function getManagedDockerSshConfigPath(): string {
  return path.join(os.homedir(), '.ssh', 'agy-docker.conf');
}

export function getLocalCtrDir(): string {
  return path.join(os.homedir(), '.antigravity-ctr');
}

/**
 * Matches antigravity-remote-openssh's exact authority encoding (`ssh-remote+<hex JSON>`)
 * so opened folders automatically sync under the host item in `SSH (Antigravity)`.
 */
export function encodeAntigravitySshAuthority(hostAlias: string): string {
  const payload = JSON.stringify({ hostName: hostAlias });
  return `ssh-remote+${Buffer.from(payload, 'utf8').toString('hex')}`;
}

export function decodeAntigravitySshAuthority(authority: string): string | undefined {
  const decoded = decodeURIComponent(authority || '');
  if (!decoded.startsWith('ssh-remote+')) {
    return undefined;
  }
  const rest = decoded.slice('ssh-remote+'.length);
  try {
    const parsed = JSON.parse(Buffer.from(rest, 'hex').toString('utf8'));
    if (parsed && typeof parsed.hostName === 'string') {
      return parsed.hostName;
    }
  } catch {
    // Fallback for plain unencoded ssh-remote+<alias>
  }
  return rest || undefined;
}

export interface LocalKeyBundle {
  privateKeyPath: string;
  publicKey: string;
  authorizedKeysContent: string;
}

export async function ensureLocalAgentKey(): Promise<LocalKeyBundle> {
  const dir = getLocalCtrDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const privPath = path.join(dir, 'id_ed25519');
  const pubPath = `${privPath}.pub`;

  if (!fs.existsSync(privPath) || !fs.existsSync(pubPath)) {
    for (const p of [privPath, pubPath]) {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    }
    await execFileAsync(
      'ssh-keygen',
      ['-t', 'ed25519', '-N', '', '-f', privPath, '-C', 'agy-remote-docker', '-q'],
      { env: getEnrichedEnv() }
    );
  }
  try {
    fs.chmodSync(privPath, 0o600);
  } catch {
    // Ignore chmod error on Windows
  }

  const agentPub = fs.readFileSync(pubPath, 'utf8').trim();
  const keys = new Set<string>([agentPub]);

  for (const name of ['id_ed25519.pub', 'id_rsa.pub', 'id_ecdsa.pub']) {
    const candidate = path.join(os.homedir(), '.ssh', name);
    if (fs.existsSync(candidate)) {
      const content = fs.readFileSync(candidate, 'utf8').trim();
      if (content) {
        keys.add(content);
      }
    }
  }

  return {
    privateKeyPath: privPath,
    publicKey: agentPub,
    authorizedKeysContent: Array.from(keys).join('\n') + '\n',
  };
}

export interface SshConfigHostEntry {
  alias: string;
  hostName?: string;
  user?: string;
  port?: string;
}

export function isManagedDockerHostAlias(alias: string): boolean {
  return alias.startsWith('docker.') || alias.startsWith('agy-ctr-');
}

export function listSshConfigHosts(): SshConfigHostEntry[] {
  const results: SshConfigHostEntry[] = [];
  const seen = new Set<string>();

  for (const cfgPath of getPrimarySshConfigPaths()) {
    if (!fs.existsSync(cfgPath)) {
      continue;
    }
    const lines = fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/);
    let currentEntries: SshConfigHostEntry[] = [];

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const match = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)\s+(.*)$/);
      if (!match) {
        continue;
      }
      const key = match[1].toLowerCase();
      const val = match[2].trim();

      if (key === 'host') {
        currentEntries = [];
        const tokens = val.split(/\s+/).filter(Boolean);
        for (const tok of tokens) {
          if (
            tok.includes('*') ||
            tok.includes('?') ||
            tok.startsWith('!') ||
            isManagedDockerHostAlias(tok) ||
            tok === 'localhost'
          ) {
            continue;
          }
          if (!seen.has(tok)) {
            seen.add(tok);
            const entry: SshConfigHostEntry = { alias: tok };
            results.push(entry);
            currentEntries.push(entry);
          }
        }
      } else if (key === 'match') {
        currentEntries = [];
      } else if (currentEntries.length > 0) {
        if (key === 'hostname') {
          for (const e of currentEntries) {
            e.hostName = val;
          }
        } else if (key === 'user') {
          for (const e of currentEntries) {
            e.user = val;
          }
        } else if (key === 'port') {
          for (const e of currentEntries) {
            e.port = val;
          }
        }
      }
    }
  }
  return results;
}

export function getSshConfigUserForAlias(alias?: string): string | undefined {
  if (!alias) {
    return undefined;
  }
  const found = listSshConfigHosts().find((h) => h.alias === alias);
  return found?.user;
}

export function validateContainerName(name: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) {
    throw new Error(`非法容器名称: "${name}"（仅允许字母、数字、下划线、点、短横线）`);
  }
}

export function validateContainerUser(user?: string): void {
  if (user && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$|^[0-9]+(:[0-9]+)?$/.test(user)) {
    throw new Error(`非法容器用户名/UID: "${user}"`);
  }
}

export function buildServerSshArgs(server: RemoteServerConfig): string[] {
  if (server.mode === 'sshConfig') {
    if (!server.sshHostAlias) {
      throw new Error('SSH Host 别名不能为空');
    }
    return [server.sshHostAlias];
  }

  if (!server.host) {
    throw new Error('服务器 IP/域名不能为空');
  }
  const args: string[] = [];
  const port = server.port || 22;
  if (port !== 22) {
    args.push('-p', String(port));
  }
  if (server.identityFile) {
    args.push('-i', expandTilde(server.identityFile));
  }
  if (server.proxyJump) {
    args.push('-J', server.proxyJump);
  }
  const user = server.user || 'root';
  args.push(`${user}@${server.host}`);
  return args;
}

function posixQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function buildLegacyContainerHostAlias(
  server: RemoteServerConfig,
  containerName: string
): string {
  const srvBase = (
    server.mode === 'sshConfig'
      ? server.sshHostAlias || 'host'
      : server.host || 'host'
  ).replace(/[^a-zA-Z0-9_.-]/g, '_');
  const ctrBase = containerName.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const hash = crypto
    .createHash('sha1')
    .update(`${server.id}::${containerName}`)
    .digest('hex')
    .slice(0, 6);
  return `agy-ctr-${srvBase.slice(0, 18)}-${ctrBase.slice(0, 22)}-${hash}`;
}

/**
 * Clean, human-readable SSH alias displayed directly in `SSH (Antigravity)`:
 * e.g. `docker.dev_host.my_container`
 */
export function buildContainerHostAlias(
  server: RemoteServerConfig,
  containerName: string,
  containerUser?: string
): string {
  const rawSrv =
    server.mode === 'sshConfig'
      ? server.sshHostAlias || 'host'
      : `${server.host || 'host'}${server.port && server.port !== 22 ? '_' + server.port : ''}`;
  const srvSlug = rawSrv.replace(/[^a-zA-Z0-9_-]/g, '_');
  const ctrSlug = containerName.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const userSuffix = containerUser
    ? `.${containerUser.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    : '';
  return `docker.${srvSlug}.${ctrSlug}${userSuffix}`;
}

export function ensureTopLevelInclude(): void {
  const sshDir = path.join(os.homedir(), '.ssh');
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });

  const managedPath = getManagedDockerSshConfigPath();
  if (!fs.existsSync(managedPath)) {
    fs.writeFileSync(
      managedPath,
      '# Managed by Remote Docker (Antigravity) extension. Do not edit blocks manually.\n',
      { mode: 0o600 }
    );
  } else {
    try {
      fs.chmodSync(managedPath, 0o600);
    } catch {
      // Ignore on Windows
    }
  }

  const includeDirective =
    process.platform === 'win32'
      ? `Include "${managedPath.replace(/\\/g, '/')}"`
      : 'Include ~/.ssh/agy-docker.conf';

  for (const cfgPath of getPrimarySshConfigPaths()) {
    const dir = path.dirname(cfgPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(cfgPath)) {
      fs.writeFileSync(cfgPath, `${includeDirective}\n`, { mode: 0o600 });
      continue;
    }

    const content = fs.readFileSync(cfgPath, 'utf8');
    const lines = content.split(/\r?\n/);

    // Check whether Include appears BEFORE the first Host or Match block!
    let firstBlockIdx = lines.length;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*(Host|Match)\s+/i.test(lines[i])) {
        firstBlockIdx = i;
        break;
      }
    }

    const isIncludeLine = (line: string): boolean => {
      const t = line.trim();
      return /^Include\s+.*agy-docker\.conf"?$/i.test(t);
    };

    const topHasInclude = lines.slice(0, firstBlockIdx).some(isIncludeLine);
    if (topHasInclude) {
      continue;
    }

    // Remove any misplaced Include inside a Host block and prepend cleanly at Line 1
    const cleaned = lines.filter((l) => !isIncludeLine(l));
    const updated = `${includeDirective}\n\n${cleaned.join('\n').replace(/^\n+/, '')}`;
    fs.writeFileSync(cfgPath, updated, { mode: 0o600 });
  }
}

export interface ManagedDockerSshEntry {
  alias: string;
  legacyAlias?: string;
  server: RemoteServerConfig;
  containerName: string;
  containerUser?: string;
}

function formatManagedSshBlock(
  entry: ManagedDockerSshEntry,
  privateKeyPath: string
): string {
  const sshBin = getSshExecutable();
  const serverArgs = buildServerSshArgs(entry.server);
  const remoteCmd = `sh ~/.antigravity-ctr/cache/enter-ctr.sh '${entry.containerName}' '${entry.containerUser || ''}'`;

  let proxyCommand: string;
  if (process.platform === 'win32') {
    const winArgs = serverArgs.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ');
    proxyCommand = `"${sshBin}" -T -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=6 ${winArgs} "${remoteCmd}"`;
  } else {
    const quotedSsh = posixQuote(sshBin);
    const quotedArgs = serverArgs.map(posixQuote).join(' ');
    const localBin = path.join(os.homedir(), '.local', 'bin');
    const homeBin = path.join(os.homedir(), 'bin');
    const proxyPath = posixQuote(
      `${localBin}:${homeBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
    );
    proxyCommand = `/usr/bin/env PATH=${proxyPath} ${quotedSsh} -T -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=6 ${quotedArgs} "${remoteCmd}"`;
  }

  const keyFileFormatted =
    process.platform === 'win32'
      ? `"${privateKeyPath.replace(/\\/g, '/')}"`
      : `"${privateKeyPath}"`;
  const nullKnownHosts = process.platform === 'win32' ? 'NUL' : '/dev/null';

  // `antigravity-remote-openssh` displays only the FIRST token on `Host ...`,
  // while OpenSSH matches ALL tokens so existing open windows on legacy aliases stay connected!
  const hostTokens = [entry.alias];
  if (entry.legacyAlias && entry.legacyAlias !== entry.alias) {
    hostTokens.push(entry.legacyAlias);
  }

  const metaJson = JSON.stringify({
    alias: entry.alias,
    legacyAlias: entry.legacyAlias,
    server: entry.server,
    containerName: entry.containerName,
    containerUser: entry.containerUser || '',
  });

  return [
    `# BEGIN ${entry.alias}`,
    `# AGY_META ${metaJson}`,
    `Host ${hostTokens.join(' ')}`,
    `    HostName 127.0.0.1`,
    `    User ${entry.containerUser || 'root'}`,
    `    IdentityFile ${keyFileFormatted}`,
    `    IdentitiesOnly yes`,
    `    StrictHostKeyChecking no`,
    `    UserKnownHostsFile ${nullKnownHosts}`,
    `    LogLevel ERROR`,
    `    ServerAliveInterval 30`,
    `    ServerAliveCountMax 6`,
    `    TCPKeepAlive yes`,
    `    ProxyCommand ${proxyCommand}`,
    `# END ${entry.alias}`,
  ].join('\n');
}

export async function upsertContainerSshEntry(
  server: RemoteServerConfig,
  containerName: string,
  containerUser?: string
): Promise<string> {
  validateContainerName(containerName);
  validateContainerUser(containerUser);

  const keyBundle = await ensureLocalAgentKey();
  ensureTopLevelInclude();

  const alias = buildContainerHostAlias(server, containerName, containerUser);
  const legacyAlias = buildLegacyContainerHostAlias(server, containerName);
  const block = formatManagedSshBlock(
    { alias, legacyAlias, server, containerName, containerUser },
    keyBundle.privateKeyPath
  );

  const managedPath = getManagedDockerSshConfigPath();
  let existing = fs.existsSync(managedPath) ? fs.readFileSync(managedPath, 'utf8') : '';

  // Remove any older block with either the current alias or the legacy alias
  for (const targetAlias of [alias, legacyAlias]) {
    const beginMarker = `# BEGIN ${targetAlias}`;
    const endMarker = `# END ${targetAlias}`;
    const sIdx = existing.indexOf(beginMarker);
    const eIdx = existing.indexOf(endMarker);
    if (sIdx >= 0 && eIdx > sIdx) {
      existing =
        existing.slice(0, sIdx).trimEnd() +
        '\n' +
        existing.slice(eIdx + endMarker.length).trimStart();
    }
  }

  existing = existing.trimEnd() + '\n\n' + block + '\n';
  fs.writeFileSync(managedPath, existing.replace(/^\n+/, ''), { mode: 0o600 });
  return alias;
}

export function listManagedDockerSshEntries(
  knownServers: RemoteServerConfig[] = []
): ManagedDockerSshEntry[] {
  const managedPath = getManagedDockerSshConfigPath();
  if (!fs.existsSync(managedPath)) {
    return [];
  }
  const content = fs.readFileSync(managedPath, 'utf8');
  const blockRegex = /# BEGIN ([^\r\n]+)\r?\n([\s\S]*?)# END \1/g;
  const entries: ManagedDockerSshEntry[] = [];

  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(content)) !== null) {
    const blockAlias = match[1].trim();
    const body = match[2];

    const metaMatch = body.match(/^#\s*AGY_META\s+(.+)$/m);
    if (metaMatch) {
      try {
        const parsed = JSON.parse(metaMatch[1].trim());
        if (parsed && parsed.server && parsed.containerName) {
          entries.push({
            alias: parsed.alias || blockAlias,
            legacyAlias: parsed.legacyAlias,
            server: parsed.server,
            containerName: parsed.containerName,
            containerUser: parsed.containerUser || undefined,
          });
          continue;
        }
      } catch {
        // Fallback to ProxyCommand parsing below
      }
    }

    // Legacy block parser (`# BEGIN agy-ctr-...`)
    const ctrMatch = body.match(/enter-ctr\.sh\s+'([^']+)'\s+'([^']*)'/);
    if (!ctrMatch) {
      continue;
    }
    const containerName = ctrMatch[1];
    const containerUser = ctrMatch[2] || undefined;

    let matchedServer = knownServers.find(
      (srv) =>
        buildLegacyContainerHostAlias(srv, containerName) === blockAlias ||
        buildContainerHostAlias(srv, containerName, containerUser) === blockAlias
    );

    if (!matchedServer) {
      const sshHostMatch = body.match(/\bssh(?:\.exe)?\s+-T\s+([^\s"']+)\s+"/);
      if (sshHostMatch) {
        const hostToken = sshHostMatch[1];
        if (!hostToken.includes('@')) {
          matchedServer = {
            id: `ssh:${hostToken}`,
            label: hostToken,
            mode: 'sshConfig',
            sshHostAlias: hostToken,
          };
        }
      }
    }

    if (matchedServer) {
      entries.push({
        alias: blockAlias,
        legacyAlias: blockAlias.startsWith('agy-ctr-') ? blockAlias : undefined,
        server: matchedServer,
        containerName,
        containerUser,
      });
    }
  }

  return entries;
}

export function findManagedDockerSshEntry(
  aliasOrHostname: string,
  knownServers: RemoteServerConfig[] = []
): ManagedDockerSshEntry | undefined {
  return listManagedDockerSshEntries(knownServers).find(
    (e) => e.alias === aliasOrHostname || e.legacyAlias === aliasOrHostname
  );
}

export function removeContainerSshEntry(aliasOrHostname: string): boolean {
  const managedPath = getManagedDockerSshConfigPath();
  if (!fs.existsSync(managedPath)) {
    return false;
  }
  const entries = listManagedDockerSshEntries();
  const target = entries.find(
    (e) => e.alias === aliasOrHostname || e.legacyAlias === aliasOrHostname
  );
  const aliasesToRemove = target
    ? [target.alias, ...(target.legacyAlias ? [target.legacyAlias] : [])]
    : [aliasOrHostname];

  let content = fs.readFileSync(managedPath, 'utf8');
  let changed = false;
  for (const a of aliasesToRemove) {
    const beginMarker = `# BEGIN ${a}`;
    const endMarker = `# END ${a}`;
    const sIdx = content.indexOf(beginMarker);
    const eIdx = content.indexOf(endMarker);
    if (sIdx >= 0 && eIdx > sIdx) {
      content =
        content.slice(0, sIdx).trimEnd() +
        '\n\n' +
        content.slice(eIdx + endMarker.length).trimStart();
      changed = true;
    }
  }

  if (changed) {
    const cleaned =
      content.trim() ||
      '# Managed by Remote Docker (Antigravity) extension. Do not edit blocks manually.';
    fs.writeFileSync(managedPath, `${cleaned}\n`, { mode: 0o600 });
  }
  return changed;
}

/**
 * Automatically upgrades legacy `agy-ctr-<host>-<ctr>-<hash>` blocks in `~/.ssh/agy-docker.conf`
 * to clean `docker.<host>.<ctr>` names while keeping the legacy alias on `Host ...` for active windows.
 */
export async function migrateLegacyManagedSshEntries(
  knownServers: RemoteServerConfig[]
): Promise<boolean> {
  const managedPath = getManagedDockerSshConfigPath();
  const rawContent = fs.existsSync(managedPath)
    ? fs.readFileSync(managedPath, 'utf8')
    : '';
  const entries = listManagedDockerSshEntries(knownServers);
  if (entries.length === 0) {
    return false;
  }

  let updated = false;
  for (const entry of entries) {
    const beginMarker = `# BEGIN ${entry.alias}`;
    const endMarker = `# END ${entry.alias}`;
    const sIdx = rawContent.indexOf(beginMarker);
    const eIdx = rawContent.indexOf(endMarker);
    const blockText =
      sIdx >= 0 && eIdx > sIdx ? rawContent.slice(sIdx, eIdx) : '';
    const missingKeepAlive =
      !blockText.includes('ServerAliveInterval') ||
      !blockText.includes('-o ServerAliveInterval=');

    if (entry.alias.startsWith('agy-ctr-') || missingKeepAlive) {
      await upsertContainerSshEntry(
        entry.server,
        entry.containerName,
        entry.containerUser
      );
      updated = true;
    }
  }
  return updated;
}
