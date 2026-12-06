import os from 'node:os';
import type tls from 'node:tls';
import type { FastifyInstance } from 'fastify';
import { configFilePath, loadConfig } from './config.js';
import { createContext } from './bootstrap.js';
import { buildApp } from './app.js';
import { getSettings } from './context.js';
import { teeOutputToFile } from './util/logfile.js';

async function main() {
  const cfg = loadConfig();
  // Background runs (the Windows startup task) set VESPER_LOG_FILE=1: there is no console to read.
  if (process.env.VESPER_LOG_FILE === '1') teeOutputToFile(cfg.paths.logs);
  const { ctx, firstStart } = createContext(cfg);
  const log = (m: string) => console.log(`[vesper] ${m}`);
  log(`Vesper ${ctx.version} — data in ${cfg.dataDir} (config ${configFilePath()})`);
  log(`Master key: ${ctx.keyProviderDescription}`);

  const material = ctx.tls.getMaterial();
  const servers: FastifyInstance[] = [];
  let httpsApp: FastifyInstance | null = null;
  if (material) {
    httpsApp = await buildApp(ctx, { secure: true, https: { key: material.key, cert: material.cert } });
    ctx.tls.onChange = (m) => {
      (httpsApp!.server as unknown as tls.Server).setSecureContext({ key: m.key, cert: m.cert });
      log('HTTPS certificate reloaded');
    };
    await httpsApp.listen({ host: cfg.server.host, port: cfg.server.httpsPort });
    servers.push(httpsApp);
  }
  const httpApp = await buildApp(ctx, { secure: false, redirectToHttps: material ? { port: cfg.server.httpsPort } : null });
  await httpApp.listen({ host: cfg.server.host, port: cfg.server.httpPort });
  servers.push(httpApp);

  ctx.jobs.start();
  ctx.backup.startScheduler();
  ctx.anisette.startScheduler();
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => unknown) => {
    const t = setInterval(() => {
      Promise.resolve()
        .then(fn)
        .catch((e) => console.error('[vesper] background task failed:', e));
    }, ms);
    t.unref();
    timers.push(t);
  };
  every(60 * 60_000, () => ctx.storage.cleanup());
  every(30 * 60_000, () => ctx.credentials.periodicChecks());
  setTimeout(() => void ctx.credentials.periodicChecks().catch(() => {}), 20_000).unref();
  // Re-check the local CA server certificate daily (new LAN address, upcoming expiry).
  if (cfg.tls.mode === 'local-ca') every(24 * 3600_000, () => ctx.tls.ensureServerCert(false));

  const lan = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a!.address);
  const hosts = ['localhost', ...lan];
  if (material) {
    log(`HTTPS: ${hosts.map((h) => `https://${h}:${cfg.server.httpsPort}/`).join('  ')}`);
    log(`HTTP (device trust page and redirect): ${hosts.map((h) => `http://${h}:${cfg.server.httpPort}/trust`).join('  ')}`);
  } else {
    log(`HTTP only: ${hosts.map((h) => `http://${h}:${cfg.server.httpPort}/`).join('  ')}`);
    log('HTTPS is off; installing the PWA on iOS, push and over-the-air installs need HTTPS.');
  }
  if (firstStart || ctx.db.scalar('SELECT COUNT(*) FROM users') === 0) {
    log('First start: open the address above in a browser to create the administrator account. The recovery key is shown there once.');
  }
  log(`Anisette mode: ${getSettings(ctx.db).anisette.mode}; jobs run ${cfg.limits.jobConcurrency} at a time.`);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received, shutting down`);
    for (const t of timers) clearInterval(t);
    await Promise.allSettled(servers.map((s) => s.close()));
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
  console.error(`[vesper] failed to start: ${(e as Error).stack ?? e}`);
  process.exit(1);
});
