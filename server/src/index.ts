import os from 'node:os';
import type http from 'node:http';
import type tls from 'node:tls';
import type { FastifyInstance } from 'fastify';
import { configFilePath, loadConfig } from './config.js';
import { createContext } from './bootstrap.js';
import { buildApp } from './app.js';
import { getSettings } from './context.js';
import { teeOutputToFile } from './util/logfile.js';
import { errInfo, logger } from './diag.js';
import { SharedPortListener } from './http/listener.js';

const dlog = logger('process');

async function main() {
  const cfg = loadConfig();
  // Background runs (the Windows startup task) set VESPER_LOG_FILE=1: there is no console to read.
  if (process.env.VESPER_LOG_FILE === '1') teeOutputToFile(cfg.paths.logs);
  const { ctx, firstStart } = createContext(cfg);
  const log = (m: string) => console.log(`[vesper] ${m}`);
  log(`Vesper ${ctx.version} — data in ${cfg.dataDir} (config ${configFilePath()})`);
  log(`Master key: ${ctx.keyProviderDescription}`);

  const material = ctx.tls.getMaterial();
  const apps: FastifyInstance[] = [];
  let httpsApp: FastifyInstance | null = null;
  if (material) {
    httpsApp = await buildApp(ctx, { secure: true, https: { key: material.key, cert: material.cert } });
    ctx.tls.onChange = (m) => {
      (httpsApp!.server as unknown as tls.Server).setSecureContext({ key: m.key, cert: m.cert });
      log('HTTPS certificate reloaded');
    };
    await httpsApp.ready();
    apps.push(httpsApp);
  }
  const httpApp = await buildApp(ctx, { secure: false, redirectToHttps: !!material });
  await httpApp.ready();
  apps.push(httpApp);

  // HTTPS and plain HTTP share one port; each connection is routed by its first byte.
  const listener = new SharedPortListener(cfg.server.host, httpsApp ? (httpsApp.server as unknown as tls.Server) : null, httpApp.server as http.Server);
  try {
    await listener.listen(cfg.server.port);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'EADDRINUSE') throw new Error(`Port ${cfg.server.port} is already in use. Stop the other program, or choose another port: npm run cli -- set-port <port> (start.bat -Port <port> on Windows).`);
    if (err.code === 'EACCES') throw new Error(`Port ${cfg.server.port} needs administrator rights on this system. Choose a port above 1024.`);
    throw e;
  }
  ctx.server = {
    get port() {
      return listener.port;
    },
    async move(port: number) {
      await listener.move(port);
      cfg.server.port = port;
      log(`Now listening on port ${port}`);
      printAddresses();
    },
    configFile: configFilePath(),
  };

  ctx.jobs.start();
  ctx.backup.startScheduler();
  ctx.anisette.startScheduler();
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => unknown) => {
    const t = setInterval(() => {
      Promise.resolve()
        .then(fn)
        .catch((e) => dlog.error('background task failed', { err: errInfo(e) }));
    }, ms);
    t.unref();
    timers.push(t);
  };
  every(60 * 60_000, () => ctx.storage.cleanup());
  every(30 * 60_000, () => ctx.credentials.periodicChecks());
  setTimeout(() => void ctx.credentials.periodicChecks().catch(() => {}), 20_000).unref();
  // Re-check the local CA server certificate daily (new LAN address, upcoming expiry).
  if (cfg.tls.mode === 'local-ca') every(24 * 3600_000, () => ctx.tls.ensureServerCert(false));

  function printAddresses() {
    const lan = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a!.address);
    const hosts = ['localhost', ...lan];
    const port = listener.port;
    if (material) {
      log(`App (HTTPS): ${hosts.map((h) => `https://${h}:${port}/`).join('  ')}`);
      log(`Device trust page (HTTP, same port): ${hosts.map((h) => `http://${h}:${port}/trust`).join('  ')}`);
    } else {
      log(`HTTP only: ${hosts.map((h) => `http://${h}:${port}/`).join('  ')}`);
      log('HTTPS is off; installing the PWA on iOS, push and over-the-air installs need HTTPS.');
    }
  }
  printAddresses();
  if (firstStart || ctx.db.scalar('SELECT COUNT(*) FROM users') === 0) {
    log('First start: open the address above in a browser to create the administrator account. The recovery key is shown there once.');
  }
  log(`Anisette mode: ${getSettings(ctx.db).anisette.mode}; jobs run ${cfg.limits.jobConcurrency} at a time.`);

  // An error nobody handled should reach the log with its stack, not vanish with the process.
  process.on('unhandledRejection', (reason) => {
    dlog.error('unhandled promise rejection (the server keeps running)', { err: errInfo(reason) });
  });
  process.on('uncaughtException', (e, origin) => {
    dlog.error('uncaught exception, stopping', { origin, err: errInfo(e) });
    process.exit(1);
  });
  process.on('warning', (w) => dlog.warn('node process warning', { err: errInfo(w) }));
  process.on('exit', (code) => dlog.info('process exiting', { code }));

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received, shutting down`);
    for (const t of timers) clearInterval(t);
    await listener.close();
    await Promise.allSettled(apps.map((a) => a.close()));
    await ctx.jobs.stop();
    ctx.backup.stop();
    ctx.anisette.stop();
    ctx.db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
  // Windows: closing the console window (start.bat) raises SIGHUP; Windows ends the process a few seconds later.
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
}

main().catch((e) => {
  dlog.error('failed to start', { err: errInfo(e) });
  process.exit(1);
});
