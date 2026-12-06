import type { FastifyRequest } from 'fastify';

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
  return typeof host === 'string' && HOST.test(host) ? host : null;
}

/**
 * True when the request was HTTPS: a TLS connection to Vesper, or X-Forwarded-Proto: https from a
 * trusted proxy that terminated TLS in front of a plain-HTTP connection.
 */
export function requestIsHttps(req: FastifyRequest): boolean {
  return (req.raw.socket as { encrypted?: boolean }).encrypted === true || req.protocol === 'https';
}
