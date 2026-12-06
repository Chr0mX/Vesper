import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { configFilePath, defaultConfig, loadConfig, saveConfig, ensureDirectories, setConfiguredPort, updateServerConfig, validateConfig } from './config.js';
import { createKeyProvider, normalizeRecoveryKey, readRecoveryFile, restoreMasterKeyFromRecovery } from './security/keys.js';
import { keyForBackup, readBackupHeader, restoreBackup } from './services/backup.js';
import { createContext } from './bootstrap.js';
import { hashPassword } from './security/passwords.js';
import { now } from './db.js';
import { audit } from './audit.js';

/** Administrative commands that must work while the server is stopped. */

const USAGE = `Vesper administration

  npm run cli -- init-config                 Write a configuration file with the defaults
  npm run cli -- set-port <port>             Set the port for the app and the device trust page
  npm run cli -- show-port                   Print the configured port
  npm run cli -- set-public-url <https-url>  Fallback public address for install links behind a reverse proxy (or "none")
  npm run cli -- set-trusted-proxies <ips>   Reverse proxies whose X-Forwarded-* headers are believed (comma list, or "none")
  npm run cli -- recover-key                 Restore the master key on this machine from the recovery key
  npm run cli -- restore <file.vbk>          Restore a backup (stop the server first)
  npm run cli -- reset-password <username>   Set a temporary password that must be changed at sign-in
  npm run cli -- tls-regenerate              Issue a new HTTPS server certificate from the local CA
  npm run cli -- tls-fingerprint             Print the local CA fingerprint

Configuration file: ${configFilePath()}`;

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => rl.question(question, (a) => {
    rl.close();
    resolve(a.trim());
  }));
}

function temporaryPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'init-config': {
      const file = configFilePath();
      if (fs.existsSync(file)) {
        console.log(`${file} already exists; not overwritten.`);
        return;
      }
      // The data folder is where this file lives; leaving it out lets the folder be moved.
      const cfg: Partial<ReturnType<typeof defaultConfig>> = defaultConfig();
      delete cfg.dataDir;
      saveConfig(cfg as ReturnType<typeof defaultConfig>, file);
      console.log(`Wrote ${file}. Edit it, then start the server.`);
      return;
    }
    case 'set-port': {
      const port = Number(args[0]);
      setConfiguredPort(port);
      console.log(`Port set to ${port} in ${configFilePath()}. Restart Vesper to use it.`);
      return;
    }
    case 'set-public-url': {
      const raw = (args[0] ?? '').trim();
      const url = raw === 'none' ? '' : raw.replace(/\/$/, '');
      if (!url && raw !== 'none') throw new Error('Give an https:// address such as https://sign.example.com, or "none" to clear it');
      if (url && !/^https:\/\/[^/]+$/.test(url)) throw new Error('The public address must be an https:// origin without a path');
      updateServerConfig({ publicBaseUrl: url });
      console.log(`Public address ${url ? `set to ${url}` : 'cleared'} in ${configFilePath()}. Restart Vesper to use it.`);
      return;
    }
    case 'set-trusted-proxies': {
      const raw = (args[0] ?? '').trim();
      if (!raw) throw new Error('Give a comma-separated list of proxy addresses (for example 192.168.1.10), or "none"');
      const list = raw === 'none' ? [] : raw.split(',').map((s) => s.trim()).filter(Boolean);
      const base = defaultConfig();
      const problems = validateConfig({ ...base, server: { ...base.server, trustedProxies: list } });
      if (problems.length) throw new Error(problems.join('; '));
      updateServerConfig({ trustedProxies: list });
      console.log(`Trusted proxies ${list.length ? list.join(', ') : 'cleared'} in ${configFilePath()}. Restart Vesper to use them.`);
      return;
    }
    case 'show-port': {
      console.log(loadConfig().server.port);
      return;
    }
    case 'recover-key': {
      const cfg = loadConfig();
      ensureDirectories(cfg);
      if (!readRecoveryFile(cfg.paths.secrets)) throw new Error(`No recovery file in ${cfg.paths.secrets}. Restore the secrets folder or a backup first.`);
      const provider = createKeyProvider(cfg.security.keyProvider, cfg.paths.secrets);
      if (provider.exists()) throw new Error(`A master key already exists (${provider.describe()}). Nothing to recover.`);
      const key = normalizeRecoveryKey(await ask('Recovery key: '));
      restoreMasterKeyFromRecovery(provider, cfg.paths.secrets, key);
      console.log(`Master key restored to ${provider.describe()}.`);
      return;
    }
    case 'restore': {
      const file = args[0];
      if (!file || !fs.existsSync(file)) throw new Error('Give the path of a .vbk backup file');
      const cfg = loadConfig();
      ensureDirectories(cfg);
      const provider = createKeyProvider(cfg.security.keyProvider, cfg.paths.secrets);
      const { header } = readBackupHeader(path.resolve(file));
      console.log(`Backup from ${new Date(header.createdAt).toISOString()} on ${header.host} (contains ${header.includes.join(', ')})`);
      let resolved;
      try {
        resolved = keyForBackup(header, { master: provider.exists() ? provider.load() : undefined });
      } catch {
        const rk = normalizeRecoveryKey(await ask('This backup needs its recovery key: '));
        resolved = keyForBackup(header, { recoveryKey: rk });
      }
      const answer = await ask(`Replace the data in ${cfg.dataDir}? The current data is moved aside first. Type "restore": `);
      if (answer !== 'restore') {
        console.log('Cancelled.');
        return;
      }
      const r = await restoreBackup(cfg, path.resolve(file), resolved.key);
      if (resolved.via === 'recovery' || !provider.exists()) provider.store(resolved.master);
      console.log(`Restored. The previous data is in ${r.movedTo}. Start the server.`);
      return;
    }
    case 'reset-password': {
      const username = args[0];
      if (!username) throw new Error('Give the username');
      const { ctx } = createContext(loadConfig());
      const u = ctx.db.get('SELECT id FROM users WHERE username = ?', username);
      if (!u) throw new Error(`No user named ${username}`);
      const pw = temporaryPassword();
      ctx.db.run('UPDATE users SET password_hash = ?, must_change_password = 1, failed_logins = 0, locked_until = NULL, disabled = 0, updated_at = ? WHERE id = ?', await hashPassword(pw), now(), u.id);
      ctx.auth.revokeUserSessions(u.id);
      audit(ctx.db, { id: null, username: 'cli' }, 'user.password_reset', { type: 'user', id: u.id }, { username, via: 'cli' });
      ctx.db.close();
      console.log(`Temporary password for ${username}: ${pw}\nIt must be changed at the next sign-in.`);
      return;
    }
    case 'tls-regenerate': {
      const cfg = loadConfig();
      if (cfg.tls.mode !== 'local-ca') throw new Error('tls.mode is not local-ca');
      const { ctx } = createContext(cfg);
      ctx.tls.ensureServerCert(true);
      const st = ctx.tls.getStatus();
      ctx.db.close();
      console.log(`New server certificate for ${st.names.join(', ')}, valid until ${st.serverNotAfter}. Restart the server if it is running.`);
      return;
    }
    case 'tls-fingerprint': {
      const cfg = loadConfig();
      const { ctx } = createContext(cfg);
      const st = ctx.tls.getStatus();
      ctx.db.close();
      console.log(st.caFingerprint ? `Vesper Local CA SHA-256: ${st.caFingerprint}` : `No local CA (tls.mode = ${cfg.tls.mode})`);
      return;
    }
    default:
      console.log(USAGE);
      if (cmd && cmd !== 'help') process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`Error: ${(e as Error).message}`);
  process.exit(1);
});
