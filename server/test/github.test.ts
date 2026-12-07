import test from 'node:test';
import assert from 'node:assert/strict';
import { gitBlobSha, groupFiles, parseGithubUrl } from '../src/services/github.js';

test('parseGithubUrl accepts repository, branch and folder addresses', () => {
  assert.deepEqual(parseGithubUrl('https://github.com/owner/repo'), { owner: 'owner', repo: 'repo', ref: null, dir: '' });
  assert.deepEqual(parseGithubUrl('https://github.com/owner/repo.git'), { owner: 'owner', repo: 'repo', ref: null, dir: '' });
  assert.deepEqual(parseGithubUrl('https://github.com/owner/repo/tree/main/certs/2026'), { owner: 'owner', repo: 'repo', ref: 'main', dir: 'certs/2026' });
});

test('parseGithubUrl refuses other hosts, schemes, credentials and traversal', () => {
  for (const bad of [
    'http://github.com/owner/repo',
    'https://evil.example/owner/repo',
    'https://github.com.evil.example/owner/repo',
    'https://user:pw@github.com/owner/repo',
    'https://github.com/owner',
    'https://github.com/owner/repo/blob/main/a.p12',
    'https://github.com/owner/repo/tree/main/a%2F..%2Fb',
    'https://github.com/ow ner/repo',
    'not a url',
  ]) assert.throws(() => parseGithubUrl(bad), undefined, bad);
});

test('groupFiles groups certificates and profiles by folder and skips everything else', () => {
  const e = (path: string, size = 100) => ({ path, type: 'blob', size, sha: 'a'.repeat(40) });
  const { sets, files } = groupFiles([
    e('README.md'),
    e('a/cert.p12'),
    e('a/app.mobileprovision'),
    e('a/other.mobileprovision'),
    e('b/x.PFX'),
    e('b/empty.p12', 0),
    e('b/huge.p12', 50 << 20),
    { path: 'c', type: 'tree', sha: 'b'.repeat(40) },
  ]);
  assert.equal(files, 4);
  assert.deepEqual(sets.map((s) => [s.dir, s.certificates.length, s.profiles.length]), [['a', 1, 2], ['b', 1, 0]]);
});

test('groupFiles limits the listing to a folder', () => {
  const e = (path: string) => ({ path, type: 'blob', size: 10, sha: 'c'.repeat(40) });
  const { sets } = groupFiles([e('keep/a.p12'), e('keepers/b.p12'), e('other/c.p12')], 'keep');
  assert.deepEqual(sets.map((s) => s.dir), ['keep']);
});

test('gitBlobSha matches Git for known content', () => {
  assert.equal(gitBlobSha(Buffer.alloc(0)), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  assert.equal(gitBlobSha(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
});
