/** Structural diff of two content items (pure). Paths use dots and [index] for arrays. */
export interface Change {
  path: string;
  op: 'added' | 'removed' | 'changed';
  from?: unknown;
  to?: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isPrimitiveArray = (v: unknown): v is unknown[] =>
  Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object');

export function diffContent(from: unknown, to: unknown, path = ''): Change[] {
  if (from === to) return [];
  if (from === undefined) return [{ path: path || '(item)', op: 'added', to }];
  if (to === undefined) return [{ path: path || '(item)', op: 'removed', from }];
  if (isPrimitiveArray(from) && isPrimitiveArray(to)) {
    return JSON.stringify(from) === JSON.stringify(to)
      ? []
      : [{ path: path || '(item)', op: 'changed', from, to }];
  }
  if (Array.isArray(from) && Array.isArray(to)) {
    const out: Change[] = [];
    for (let i = 0; i < Math.max(from.length, to.length); i++)
      out.push(...diffContent(from[i], to[i], `${path}[${i}]`));
    return out;
  }
  if (isObject(from) && isObject(to)) {
    const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort();
    return keys.flatMap((k) => diffContent(from[k], to[k], path ? `${path}.${k}` : k));
  }
  return [{ path: path || '(item)', op: 'changed', from, to }];
}
