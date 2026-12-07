import type { FastifyRequest } from 'fastify';
import { logger, proxyHeaders, safeUrl, type Fields } from '../diag.js';

const log = logger('origin');

// A DNS name, IPv4 address or bracketed IPv6 address with an optional port. Anything else in a
// Host or X-Forwarded-Host header is ignored instead of being copied into links and redirects.
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;

/**
 * The host (with port, when the client used one) the browser used to reach Vesper. Behind a
 * trusted reverse proxy this is X-Forwarded-Host, otherwise the Host header; Fastify decides which
 * according to server.trustedProxies. Null when the header is missing or malformed.
 */
export function requestHost(req: FastifyRequest): string | null {
  const host = req.host;
  if (typeof host === 'string' && HOST.test(host)) return host;
  // Without a usable host no install or redirect link can be built; say why once per distinct value.
  const shown = typeof host === 'string' ? host.slice(0, 80) : String(host);
  if (!warnedHosts.has(shown) && warnedHosts.size < 50) {
    warnedHosts.add(shown);
    log.warn('request host is missing or malformed and was ignored', { host: shown, fwdHost: req.headers['x-forwarded-host'], hostHeader: req.headers.host, trustedProxyApplied: req.ip !== req.socket.remoteAddress, url: safeUrl(req.url) });
  }
  return null;
}

const warnedHosts = new Set<string>();

/** One line of request context for proxy and OTA diagnostics: what the server believes the public address is. */
export function requestContext(req: FastifyRequest): Fields {
  return {
    host: requestHost(req),
    https: requestIsHttps(req),
    socketTls: (req.raw.socket as { encrypted?: boolean }).encrypted === true,
    protocol: req.protocol,
    ip: req.ip,
    peer: req.socket.remoteAddress,
    ...proxyHeaders(req.headers),
  };
}

/**
 * True when the request was HTTPS: a TLS connection to Vesper, or X-Forwarded-Proto: https from a
 * trusted proxy that terminated TLS in front of a plain-HTTP connection.
 */
export function requestIsHttps(req: FastifyRequest): boolean {
  return (req.raw.socket as { encrypted?: boolean }).encrypted === true || req.protocol === 'https';
}
