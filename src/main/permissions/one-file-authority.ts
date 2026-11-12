import { constants, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import { WorkspaceError } from '../workspace/workspace';
import type { ChangeAuthorization, ChangeOperation } from './change-approval';
import { PermissionService, type ExactFileBinding, type ExactFileSelection } from './permission-service';

export type OneFileSelection = ExactFileSelection;
const MAX_READ_BYTES = 1024 * 1024;

function validateOpened(selection: OneFileSelection, stat: BigIntStats, maxBytes: number): void {
  const identity = selection.fileIdentity;
  if (!identity || !stat.isFile() || stat.nlink !== 1n || stat.ino.toString() !== identity.ino || stat.dev < 0n ||
      stat.dev !== 0n && identity.dev !== '0' && stat.dev.toString() !== identity.dev)
    throw new WorkspaceError('IO_ERROR', 'Exact file identity changed');
  if (stat.size > BigInt(maxBytes)) throw new WorkspaceError('TOO_LARGE', 'Exact file exceeds the read limit');
}

/** Host-only entry point. A selected file never becomes a workspace capability. */
export class OneFileAuthority {
  constructor(private readonly permissions: PermissionService) {}

  select(absolutePath: string, binding: ExactFileBinding): Promise<OneFileSelection> {
    return this.permissions.inspectExactFile(absolutePath, binding);
  }

  /** Call only after the user chose a new file or explicitly requested overwrite. */
  authorizeChange(selection: OneFileSelection, operation: ChangeOperation, binding: ExactFileBinding): ChangeAuthorization {
    const exactFile = this.permissions.issueExactFile(selection, operation, binding);
    return Object.freeze({ exactFile, assertCurrent: binding.assertCurrent.bind(binding) });
  }

  /** One bounded exact-file read, used by fresh user history/restore actions. */
  async readText(selection: OneFileSelection, options: ExactFileBinding & { maxBytes: number }): Promise<string> {
    if (!Number.isInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > MAX_READ_BYTES)
      throw new WorkspaceError('TOO_LARGE', 'Invalid exact-file read limit');
    const token = this.permissions.issueExactFile(selection, 'read', options);
    const reservation = this.permissions.reserveExactFile(token, selection.parent, selection.basename, 'read');
    const check = () => this.permissions.assertExactFile(reservation, selection.parent, selection.basename, 'read');
    try {
      await check();
      const handle = await open(selection.absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let result: string;
      try {
        const before = await handle.stat({ bigint: true });
        validateOpened(selection, before, options.maxBytes);
        await check();
        const bytes = Buffer.alloc(options.maxBytes + 1);
        let length = 0;
        while (length < bytes.length) {
          await check();
          const result = await handle.read(bytes, length, bytes.length - length, length);
          if (!result.bytesRead) break;
          length += result.bytesRead;
        }
        if (length > options.maxBytes) throw new WorkspaceError('TOO_LARGE', 'Exact file exceeds the read limit');
        const after = await handle.stat({ bigint: true });
        validateOpened(selection, after, options.maxBytes);
        if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || BigInt(length) !== after.size)
          throw new WorkspaceError('IO_ERROR', 'Exact file changed while reading');
        await check();
        const content = bytes.subarray(0, length);
        if (content.some(byte => byte <= 0x08 || byte === 0x0b || byte === 0x0c || byte >= 0x0e && byte <= 0x1f || byte === 0x7f))
          throw new WorkspaceError('BINARY_FILE', 'Exact file is not text');
        try { result = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content); }
        catch { throw new WorkspaceError('BINARY_FILE', 'Exact file is not valid UTF-8'); }
      } finally { await handle.close(); }
      await check();
      return result;
    } finally { this.permissions.releaseExactFile(reservation); }
  }

  /** Resolves only this exact, still-identical file for an explicit OS reveal action. */
  async revealPath(selection: OneFileSelection, binding: ExactFileBinding): Promise<string> {
    const token = this.permissions.issueExactFile(selection, 'read', binding);
    const reservation = this.permissions.reserveExactFile(token, selection.parent, selection.basename, 'read');
    try {
      await this.permissions.assertExactFile(reservation, selection.parent, selection.basename, 'read');
      return selection.absolutePath;
    } finally {
      this.permissions.releaseExactFile(reservation);
      this.permissions.revokeExactFile(selection);
    }
  }

  revoke(selection: OneFileSelection): void { this.permissions.revokeExactFile(selection); }
}
