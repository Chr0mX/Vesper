import type { Certificate, Profile } from './types';

export type CredentialKind = 'paid' | 'free' | 'unknown';

const DAY = 86_400_000;

/**
 * A free Apple ID's profiles last 7 days, a paid team's a year. A profile carries no flag for this, so the length
 * of its validity is the signal; a profile without both dates is not guessed at.
 */
export function profileKind(p: Pick<Profile, 'created' | 'expires'>): CredentialKind {
  if (p.created === null || p.expires === null) return 'unknown';
  const span = p.expires - p.created;
  if (span <= 0) return 'unknown';
  return span <= 8 * DAY ? 'free' : 'paid';
}

/** A certificate takes the kind of the profiles that were made with it; one with no profile stays unknown. */
export function certificateKind(c: Pick<Certificate, 'sha1'>, profiles: readonly Profile[]): CredentialKind {
  const kinds = profiles.filter((p) => p.certificateSha1s.includes(c.sha1)).map(profileKind).filter((k) => k !== 'unknown');
  if (!kinds.length) return 'unknown';
  return kinds.includes('free') ? 'free' : 'paid';
}

/** Apple team types: 'free' is a free Apple ID; individual and organization are paid memberships. */
export function teamKind(teamType: string | null): CredentialKind {
  if (teamType === 'free') return 'free';
  if (teamType === 'individual' || teamType === 'organization') return 'paid';
  return 'unknown';
}

export const KIND_LABEL: Record<CredentialKind, string> = {
  paid: 'Paid developer account',
  free: 'Free Apple ID (7-day)',
  unknown: 'Other / not linked to a profile yet',
};

export const KIND_ORDER: CredentialKind[] = ['paid', 'free', 'unknown'];

export function groupByKind<T>(items: readonly T[], kindOf: (t: T) => CredentialKind): { kind: CredentialKind; items: T[] }[] {
  return KIND_ORDER.map((kind) => ({ kind, items: items.filter((i) => kindOf(i) === kind) })).filter((g) => g.items.length);
}
