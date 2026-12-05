import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** sha256 hex of file content with CRLF normalized to LF. */
export async function hashFile(path: string): Promise<string> {
  const buf = await readFile(path);
  const text = buf.toString('latin1').replace(/\r\n/g, '\n');
  return createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex');
}
