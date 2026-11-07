/** A local label derived from the first user message; never invokes a model. */
export function sessionTitle(content: string): string | undefined {
  const text = content.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!text) return undefined;
  const points = Array.from(text);
  return points.length > 32 ? points.slice(0, 32).join('') + '…' : text;
}
