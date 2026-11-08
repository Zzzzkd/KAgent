/** Bounded per-session message cache: the current session is never evicted,
 * other sessions fall out least-recently-used as new ones are loaded. */
export function pruneMessageCache<T>(record: Record<string, T>, currentId: string | undefined, cap = 6): Record<string, T> {
  const keys = Object.keys(record)
  if (keys.length <= cap) return record
  // Keep the newest `cap` entries (keys arrive in load order); a pinned current
  // session that would fall off replaces the oldest kept entry instead.
  const keep = new Set(keys.slice(-cap))
  if (currentId && !keep.has(currentId)) {
    const oldest = keys.find(key => keep.has(key))
    if (oldest !== undefined) { keep.delete(oldest); keep.add(currentId) }
  }
  const next: Record<string, T> = {}
  for (const key of keys) if (keep.has(key)) next[key] = record[key]
  return next
}

/** Live run timelines are transient and bounded the same way as messages. */
export function pruneTimelineSessions<K extends string>(record: Record<string, K>, currentId: string | undefined, cap = 6): Record<string, K> {
  return pruneMessageCache(record, currentId, cap)
}
