// Writes a test IPA, P12 (password "p12-pass") and wildcard profile from the test PKI, for browser runs.
import fs from 'node:fs';
import path from 'node:path';
import { createZip } from '../../src/archive/zip.js';
import { buildTestApp, makeP12, makeProfile, testPki } from './pki.js';

const out = process.argv[2];
if (!out) throw new Error('usage: make-e2e-fixtures <dir>');
fs.mkdirSync(out, { recursive: true });
const pki = testPki();
fs.writeFileSync(path.join(out, 'dev.p12'), makeP12(pki, 'p12-pass'));
fs.writeFileSync(path.join(out, 'dev.mobileprovision'), makeProfile(pki, { appId: `${pki.teamId}.*` }));
const work = fs.mkdtempSync(path.join(out, 'ipa-'));
buildTestApp(work);
await createZip({ root: work, prefix: '' }, path.join(out, 'Test.ipa'));
fs.rmSync(work, { recursive: true, force: true });
console.log(fs.readdirSync(out).join(' '));
