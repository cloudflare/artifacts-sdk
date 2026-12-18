import { ArtifactsError } from '../errors.js';
import { HASH_RE as FULL_HASH_RE } from '../routes.js';
import type { ArtifactCommit, ArtifactCommitWire, GitIdentity } from '../types.js';

function invalid(field: string, hash: string): never {
  throw new ArtifactsError(`Artifacts API sent an invalid ${field} for commit ${hash}`, { status: 0 });
}

function epochSecondsToIso(value: unknown, field: string, hash: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {return invalid(field, hash);}
  const date = new Date(value * 1000);
  if (!Number.isFinite(date.getTime())) {return invalid(field, hash);}
  return date.toISOString();
}

export function isFullHash(value: unknown): value is string {
  return typeof value === 'string' && FULL_HASH_RE.test(value);
}

function identity(person: GitIdentity): boolean {
  return typeof person?.name === 'string' && typeof person.email === 'string';
}

/** Single-object reads and log pages share the same cache admission rules. */
export function decodeCommit(wire: ArtifactCommitWire, expected?: string): ArtifactCommit {
  if (!isFullHash(wire?.hash) || (expected && wire.hash.toLowerCase() !== expected.toLowerCase())) {
    return invalid('hash', expected ?? 'in log');
  }
  const hash = wire.hash.toLowerCase();
  const authoredAt = epochSecondsToIso(wire.authoredAt, 'authoredAt', hash);
  const committedAt = epochSecondsToIso(wire.committedAt, 'committedAt', hash);
  if (!isFullHash(wire.treeHash)) {return invalid('treeHash', hash);}
  if (!Array.isArray(wire.parents) || !wire.parents.every(isFullHash)) {return invalid('parents', hash);}
  if (!identity(wire.author) || !identity(wire.committer)) {return invalid('identity', hash);}
  if (typeof wire.message !== 'string') {return invalid('message', hash);}
  return { ...wire, hash, authoredAt, committedAt };
}

export function decodeLog(wire: ReadonlyArray<ArtifactCommitWire>): Array<ArtifactCommit> {
  if (!Array.isArray(wire)) {throw new ArtifactsError('Invalid commit log', { status: 0 });}
  return wire.map((entry: ArtifactCommitWire) => decodeCommit(entry));
}
