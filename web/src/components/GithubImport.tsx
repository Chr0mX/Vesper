import { useState } from 'react';
import { post } from '../lib/api';
import { useAction } from '../lib/hooks';
import { Badge, Button, Check, ErrorNote, Field, Note, useToast } from './ui';

interface RepoFile {
  path: string;
  size: number;
  sha: string;
}
interface CertSet {
  dir: string;
  certificates: RepoFile[];
  profiles: RepoFile[];
}
interface Listing {
  repo: string;
  ref: string;
  truncated: boolean;
  files: number;
  sets: CertSet[];
}
interface ImportResult {
  certificate: unknown;
  certificateNote: string | null;
  profiles: { path: string; profile: unknown; note: string | null }[];
}

const fileName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;

/**
 * Imports a certificate (.p12) and provisioning profiles from a public GitHub repository. Vesper lists the files,
 * downloads only the ones chosen, checks them against Git's own hashes and stores them like uploaded files.
 * The password is sent once and is not stored by this form.
 */
export function GithubImport({ onDone }: { onDone: () => void }) {
  const [url, setUrl] = useState('');
  const [listing, setListing] = useState<Listing | null>(null);
  const [p12, setP12] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<string[]>([]);
  const [password, setPassword] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const find = useAction();
  const run = useAction();
  const toast = useToast();

  const search = () =>
    find.run(async () => {
      setResult(null);
      setP12(null);
      setProfiles([]);
      setListing(await post<Listing>('/api/credentials/github/list', { url }));
    });

  const doImport = () =>
    run.run(async () => {
      const r = await post<ImportResult>('/api/credentials/github/import', { url, p12Path: p12 ?? undefined, profilePaths: profiles, password });
      setPassword('');
      setResult(r);
      toast('Imported from GitHub');
      onDone();
    });

  return (
    <div className="form">
      <Field label="GitHub repository" help="The address of a public repository, or of a folder inside it (https://github.com/owner/repo/tree/main/folder).">
        {(p) => <input className="input" {...p} value={url} maxLength={300} placeholder="https://github.com/owner/repo" onChange={(e) => setUrl(e.target.value)} />}
      </Field>
      <div className="form-actions">
        <Button variant="secondary" pending={find.pending} disabled={!url.trim()} onClick={search}>
          Find certificates and profiles
        </Button>
      </div>
      <ErrorNote error={find.error} />
      {listing ? (
        listing.sets.length ? (
          <>
            <p className="faint">
              {listing.repo} · {listing.ref} · {listing.files} file{listing.files === 1 ? '' : 's'}
              {listing.truncated ? ' (the repository is large; the list may be incomplete)' : ''}
            </p>
            <ul className="list">
              {listing.sets.map((set) => (
                <li key={set.dir || '/'}>
                  <strong>{set.dir || '(top folder)'}</strong>
                  {set.certificates.map((f) => (
                    <label key={f.path} className="check-row">
                      <input type="radio" name="gh-p12" checked={p12 === f.path} onChange={() => setP12(f.path)} />
                      <span>
                        {fileName(f.path)} <Badge>certificate</Badge> <span className="faint">{kb(f.size)}</span>
                      </span>
                    </label>
                  ))}
                  {set.profiles.map((f) => (
                    <Check
                      key={f.path}
                      checked={profiles.includes(f.path)}
                      onChange={(v) => setProfiles((cur) => (v ? [...cur, f.path] : cur.filter((x) => x !== f.path)))}
                      label={
                        <>
                          {fileName(f.path)} <Badge>profile</Badge> <span className="faint">{kb(f.size)}</span>
                        </>
                      }
                    />
                  ))}
                </li>
              ))}
            </ul>
            {p12 ? (
              <Field label="Certificate password" help="Whoever published the file chooses it. It is sent once to open the file and is not kept by this form.">
                {(p) => <input className="input" {...p} type="password" autoComplete="off" value={password} maxLength={200} onChange={(e) => setPassword(e.target.value)} />}
              </Field>
            ) : null}
            <div className="form-actions">
              <Button variant="primary" pending={run.pending} disabled={!p12 && !profiles.length} onClick={doImport}>
                Import selected
              </Button>
            </div>
            <ErrorNote error={run.error} />
          </>
        ) : (
          <Note>No .p12, .pfx or .mobileprovision files were found there.</Note>
        )
      ) : null}
      {result ? (
        <Note tone="ok" title="Imported">
          {result.certificate ? (result.certificateNote ? `Certificate: ${result.certificateNote}` : 'The certificate was added.') : null}
          {result.profiles.map((p) => (
            <div key={p.path}>
              {fileName(p.path)}: {p.profile ? 'added' : p.note ?? 'skipped'}
            </div>
          ))}
        </Note>
      ) : null}
    </div>
  );
}
