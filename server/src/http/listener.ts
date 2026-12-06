import net from 'node:net';
import { Duplex } from 'node:stream';
import type http from 'node:http';
import type tls from 'node:tls';

/** A TLS connection opens with a handshake record; plain HTTP opens with an ASCII method name. */
const TLS_HANDSHAKE = 0x16;
/** A client that connects and sends nothing is dropped after this long. */
const FIRST_BYTE_TIMEOUT_MS = 30_000;

/**
 * Serves HTTP and HTTPS on one TCP port. Each connection is handed to the HTTPS or the HTTP
 * server by its first byte, so `http://host:port/trust` and `https://host:port/` share a port.
 * The port can be moved while running: the new port is bound before the old one is closed.
 */
export class SharedPortListener {
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(
    private readonly host: string,
    private readonly https: tls.Server | null,
    private readonly http: http.Server,
  ) {
    // TLS over a JavaScript stream does not know the client address. Copy it from the TCP socket,
    // so request logs, the audit log and sign-in lockouts see the real address.
    https?.prependListener('secureConnection', (t: tls.TLSSocket) => {
      const feed = (t as unknown as { _handle?: { _parentWrap?: { stream?: unknown } } })._handle?._parentWrap?.stream;
      const raw = feed ? feedSockets.get(feed as Duplex) : undefined;
      if (raw) copyAddresses(t, raw);
    });
  }

  private readonly onConnection = (socket: net.Socket) => {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), FIRST_BYTE_TIMEOUT_MS);
    socket.once('data', (chunk: Buffer) => {
      clearTimeout(timer);
      socket.pause();
      if (chunk[0] === TLS_HANDSHAKE && this.https) {
        this.https.emit('connection', tlsFeed(socket, chunk));
      } else {
        socket.unshift(chunk);
        this.http.emit('connection', socket);
        socket.resume();
      }
    });
    socket.once('close', () => clearTimeout(timer));
  };

  private bind(port: number): Promise<net.Server> {
    return new Promise((resolve, reject) => {
      const server = net.createServer({ pauseOnConnect: false }, this.onConnection);
      server.once('error', reject);
      server.listen({ host: this.host, port }, () => {
        server.off('error', reject);
        server.on('error', (e) => console.error('[vesper] listener error:', e));
        resolve(server);
      });
    });
  }

  async listen(port: number): Promise<void> {
    if (this.server) throw new Error('The listener is already running');
    this.server = await this.bind(port);
    this.port = port;
  }

  /** Binds `port`, then stops accepting on the old one. Open connections on the old port finish normally. */
  async move(port: number): Promise<void> {
    if (!this.server) return this.listen(port);
    if (port === this.port) return;
    const next = await this.bind(port);
    const old = this.server;
    this.server = next;
    this.port = port;
    old.close();
  }

  /** Stops accepting and ends every open connection. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const s of this.sockets) s.destroy();
    });
  }
}

const feedSockets = new WeakMap<Duplex, net.Socket>();

function copyAddresses(target: object, socket: net.Socket) {
  const { remoteAddress, remotePort, remoteFamily, localAddress, localPort } = socket;
  Object.defineProperties(target, {
    remoteAddress: { value: remoteAddress, configurable: true },
    remotePort: { value: remotePort, configurable: true },
    remoteFamily: { value: remoteFamily, configurable: true },
    localAddress: { value: localAddress, configurable: true },
    localPort: { value: localPort, configurable: true },
  });
}

/**
 * TLS reads from the socket's native handle, so bytes already read in JavaScript and put back
 * with unshift() would never reach it. The TLS server is given a stream that starts with those
 * bytes and then relays the socket, with backpressure in both directions.
 */
function tlsFeed(socket: net.Socket, first: Buffer): Duplex {
  const feed = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk, _enc, cb) {
      socket.write(chunk, cb);
    },
    final(cb) {
      socket.end(cb);
    },
    destroy(err, cb) {
      socket.destroy(err ?? undefined);
      cb(err);
    },
  });
  feedSockets.set(feed, socket);
  socket.on('data', (d: Buffer) => {
    if (!feed.push(d)) socket.pause();
  });
  socket.on('end', () => feed.push(null));
  socket.on('close', () => feed.destroy());
  socket.on('error', (e) => feed.destroy(e));
  feed.push(first);
  return feed;
}

/** Checks that a port can be bound, without keeping it. */
export function portAvailable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ host, port }, () => probe.close(() => resolve(true)));
  });
}
