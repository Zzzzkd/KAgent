import type Database from 'better-sqlite3';

export const GLOBAL_BODY_BYTES = 256 * 1024 * 1024;

/** All retained file bodies and verification logs share one storage budget. */
export function retainedBodyBytes(db: Database.Database): number {
  return (db.prepare(`SELECT
    (SELECT COALESCE(SUM(bytes),0) FROM artifacts) +
    (SELECT COALESCE(SUM(length(CAST(evidence_json AS BLOB))),0) FROM file_changes WHERE evidence_json <> 'null') +
    (SELECT COALESCE(SUM(length(CAST(evidence_json AS BLOB))),0) FROM output_records WHERE evidence_json <> 'null') AS total`)
    .get() as { total: number }).total;
}

export function assertBodyQuota(db: Database.Database, additionalBytes: number): void {
  if (!Number.isSafeInteger(additionalBytes) || additionalBytes < 0 || retainedBodyBytes(db) + additionalBytes > GLOBAL_BODY_BYTES)
    throw new Error('File evidence quota exceeded');
}
