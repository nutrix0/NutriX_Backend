import { Types } from 'mongoose';
import { errors } from '../../core/http/errors.js';

/** Opaque pagination cursor: base64url JSON of the last item's sort key and id. */
export interface Cursor {
  id: string;
  k?: string | number;
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

export function decodeCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.id !== 'string' || !Types.ObjectId.isValid(c.id)) throw new Error('bad id');
    if (c.k !== undefined && typeof c.k !== 'string' && typeof c.k !== 'number') {
      throw new Error('bad key');
    }
    return c;
  } catch {
    throw errors.validation([{ path: 'query.cursor', message: 'is not a valid cursor' }]);
  }
}
