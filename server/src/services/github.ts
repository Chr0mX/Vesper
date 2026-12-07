import crypto from 'node:crypto';
import { request } from '../apple/http.js';
import { logger, safeUrl } from '../diag.js';
import { badRequest } from '../http/errors.js';

/**
 * Lists and downloads certificate (.p12/.pfx) and provisioning profile (.mobileprovision) files from a public GitHub
 * repository. Files are untrusted input: they are only fetched, size-limited, hash-checked against Git's own blob
 * hash and handed to the normal import code, never executed or unpacked.
 */
const log = logger('github');
const API = 'https://api.github.com';
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9_])?$/;
const REF = /^[A-Za-z0-9._/@+-]{1,200}$/;
export const MAX_P12_BYTES = 2 << 20;
export const MAX_PROFILE_BYTES = 2 << 20;
const MAX_TREE_FILES = 5000;
const MAX_SETS = 300;

export interface RepoRef {
  owner: string;
  repo: string;
  /** Branch, tag or commit from the URL; null means the repository's default branch. */
  ref: string | null;
  /** Folder inside the repository the listing is limited to, without slashes at either end. */
  dir: string;
}

export interface RepoFile {
  path: string;
  size: number;
  sha: string;
}

export interface CertSet {
  dir: string;
  certificates: RepoFile[];
  profiles: RepoFile[];
}

export interface RepoListing {
  repo: string;
  ref: string;
  truncated: boolean;
  files: number;
  sets: CertSet[];
}

/** Accepts https://github.com/owner/repo, /tree/<branch>[/<folder>] and a trailing .git. Anything else is refused. */
export function parseGithubUrl(input: string): RepoRef {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw badRequest('Enter a GitHub repository address, for example https://github.com/owner/repo');
  }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || u.username || u.password) throw badRequest('Only https://github.com/ repositories are supported');
  const parts = u.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts.length < 2) throw badRequest('The address needs an owner and a repository name');
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/, '');
  if (!NAME.test(owner) || !NAME.test(repo)) throw badRequest('The owner or repository name has characters GitHub does not allow');
  let ref: string | null = null;
  let dir = '';
  if (parts[2] === 'tree' && parts[3]) {
    ref = parts[3];
    if (!REF.test(ref) || ref.includes('..')) throw badRequest('The branch name in the address is not valid');
    dir = parts.slice(4).join('/');
  } else if (parts.length > 2) {
    throw badRequest('Use the repository address or a /tree/<branch>/<folder> address');
  }
  if (dir.split('/').some((s) => s === '..' || s === '.') || dir.length > 300) throw badRequest('The folder in the address is not valid');
  return { owner, repo, ref, dir };
}

const isCert = (p: string) => /\.(p12|pfx)$/i.test(p);
const isProfile = (p: string) => /\.mobileprovision$/i.test(p);

/** Groups certificate and profile files by folder. Pure, so it can be checked without the network. */
export function groupFiles(entries: { path: string; type: string; size?: number; sha: string }[], dir = ''): { sets: CertSet[]; files: number } {
  const prefix = dir ? `${dir}/` : '';
  const byDir = new Map<string, CertSet>();
  let files = 0;
  for (const e of entries) {
    if (e.type !== 'blob' || !e.path.startsWith(prefix)) continue;
    const certificate = isCert(e.path);
    if (!certificate && !isProfile(e.path)) continue;
    const size = e.size ?? 0;
    if (size <= 0 || size > (certificate ? MAX_P12_BYTES : MAX_PROFILE_BYTES)) continue;
    files++;
    const d = e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '';
    const set = byDir.get(d) ?? { dir: d, certificates: [], profiles: [] };
    (certificate ? set.certificates : set.profiles).push({ path: e.path, size, sha: e.sha });
    byDir.set(d, set);
  }
  const sets = [...byDir.values()].filter((s) => s.certificates.length || s.profiles.length).sort((a, b) => a.dir.localeCompare(b.dir)).slice(0, MAX_SETS);
  return { sets, files };
}

/** Git's blob hash: sha1("blob <length>\0" + content). Proves the bytes are the ones the repository's tree lists. */
export function gitBlobSha(data: Buffer): string {
  return crypto.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

async function githubJson(path: string): Promise<Record<string, unknown>> {
  const r = await request(`${API}${path}`, {
    headers: { 'User-Agent': 'Vesper', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    timeoutMs: 20000,
    maxBytes: 16 << 20,
  });
  if (r.status === 404) throw badRequest('GitHub could not find that repository or branch. It must be public.');
  if (r.status === 403 || r.status === 429) {
    const reset = Number(r.headers['x-ratelimit-reset']);
    const when = reset ? ` Try again at ${new Date(reset * 1000).toLocaleTimeString()}.` : '';
    log.warn('GitHub refused the request (rate limit?)', { status: r.status, remaining: r.headers['x-ratelimit-remaining'], path: safeUrl(path) });
    throw badRequest(`GitHub is limiting requests from this server.${when}`);
  }
  if (r.status >= 400) throw badRequest(`GitHub answered HTTP ${r.status}`);
  try {
    return JSON.parse(r.body.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw badRequest('GitHub sent an answer that is not JSON');
  }
}

const cache = new Map<string, { at: number; listing: RepoListing }>();
const CACHE_MS = 5 * 60_000;

export async function listCertificateFiles(r: RepoRef): Promise<RepoListing> {
  const key = `${r.owner}/${r.repo}@${r.ref ?? ''}#${r.dir}`.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.listing;
  const ref = r.ref ?? String((await githubJson(`/repos/${r.owner}/${r.repo}`)).default_branch ?? '');
  if (!ref || !REF.test(ref)) throw badRequest('GitHub did not report a usable default branch');
  const tree = await githubJson(`/repos/${r.owner}/${r.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  const entries = (Array.isArray(tree.tree) ? tree.tree : []).slice(0, MAX_TREE_FILES) as { path: string; type: string; size?: number; sha: string }[];
  const { sets, files } = groupFiles(entries.filter((e) => typeof e?.path === 'string' && typeof e?.sha === 'string'), r.dir);
  const listing: RepoListing = { repo: `${r.owner}/${r.repo}`, ref, truncated: tree.truncated === true || entries.length >= MAX_TREE_FILES, files, sets };
  log.info('listed repository', { repo: listing.repo, ref, files, sets: sets.length, truncated: listing.truncated });
  if (cache.size > 50) cache.clear();
  cache.set(key, { at: Date.now(), listing });
  return listing;
}

/** Downloads one file by its Git blob ID and checks its hash and size. */
export async function fetchRepoFile(r: RepoRef, file: RepoFile, maxBytes: number): Promise<Buffer> {
  if (file.size > maxBytes) throw badRequest(`${file.path} is larger than ${Math.round(maxBytes / 1024)} KB`);
  const blob = await githubJson(`/repos/${r.owner}/${r.repo}/git/blobs/${file.sha}`);
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw badRequest('GitHub returned the file in a format Vesper does not read');
  const data = Buffer.from(blob.content, 'base64');
  if (data.length !== file.size || data.length > maxBytes) throw badRequest(`${file.path}: the downloaded size does not match the repository listing`);
  if (gitBlobSha(data) !== file.sha) throw badRequest(`${file.path}: the downloaded content does not match its Git hash`);
  return data;
}
