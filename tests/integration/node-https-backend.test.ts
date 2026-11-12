import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopBackend } from '../../src/main/app/backend';
import { SecretStore } from '../../src/main/security/secret-store';
import { SqliteStore } from '../../src/main/storage/sqlite';
import type { AppEvent } from '../../src/shared/api';

// Node integration only: actual backend/provider/agent/permissions/SQLite, no Electron.
// fetch is stubbed with a Node HTTPS adapter; production fetch transport is not tested.
// Certificate helper needs Python 3 and cryptography. It creates a fresh CA and
// localhost leaf under the test's temporary directory, not in any trust store.
const chunk = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const call = (id: string, name: string, args: object) => chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const response = (...frames: object[]) => frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';

// No process-wide CA change, global TLS bypass, or non-loopback network access.
// Node's HTTPS request verifies the chain and hostname using the supplied CA.
function localFetch(origin: string, ca: Buffer): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
    if (url.origin !== origin || url.hostname !== '127.0.0.1' || url.protocol !== 'https:') throw new Error('Unexpected network destination');
    if (init?.redirect !== 'error' || init.method !== 'POST' || typeof init.body !== 'string') throw new Error('Unexpected fetch options');
    return new Promise<Response>((resolveResponse, reject) => {
      const req = httpsRequest(url, { method: init.method, headers: init.headers as Record<string, string>, ca, rejectUnauthorized: true, signal: init.signal ?? undefined }, res => {
        // Redirects are not followed; any non-success is handled by the provider.
        resolveResponse(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode, headers: { 'content-type': String(res.headers['content-type'] ?? '') } }));
      });
      req.on('error', reject);
      req.end(init.body);
    });
  }) as typeof fetch;
}

function probe(url: string, ca?: Buffer): Promise<void> {
  return new Promise((resolveProbe, reject) => {
    const req = httpsRequest(url, { ca, rejectUnauthorized: true }, res => { res.resume(); res.on('end', resolveProbe); });
    req.on('error', reject);
    req.end();
  });
}

describe('Node HTTPS backend integration (not desktop E2E)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([true, false])('round-trips a read and an approval decision (approved=%s)', async approved => {
    const root = mkdtempSync(join(tmpdir(), 'kagent-node-https-'));
    const workspace = join(root, 'workspace');
    let backend: DesktopBackend | undefined;
    let store: SqliteStore | undefined;
    let task: Promise<void> | undefined;
    let sessionId: string | undefined;
    const requests: Array<{ url: string; authorization: string | undefined; body: any }> = [];
    let server: ReturnType<typeof createServer> | undefined;
    try {
      mkdirSync(workspace);
      writeFileSync(join(workspace, 'note.txt'), 'original');
      execFileSync(process.env.PYTHON || 'python', [resolve('tests/e2e/certificate.py'), root], { stdio: 'pipe', timeout: 10_000 });
      const ca = readFileSync(join(root, 'ca.pem'));
      server = createServer({ key: readFileSync(join(root, 'server-key.pem')), cert: readFileSync(join(root, 'server.pem')) }, (req, res) => {
        const parts: Buffer[] = [];
        req.on('data', (part: Buffer) => parts.push(part));
        req.on('end', () => {
          requests.push({ url: req.url ?? '', authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(parts).toString()) });
          const turns = [
            response(call('read-1', 'read_file', { path: 'note.txt' }), chunk({}, 'tool_calls')),
            response(call('change-1', 'propose_file_change', { path: 'note.txt', operation: 'modify', content: 'updated', description: 'Update note' }), chunk({}, 'tool_calls')),
            response(chunk({ content: 'Finished.' }), chunk({}, 'stop')),
          ];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(turns[requests.length - 1] ?? response(chunk({}, 'stop')));
        });
      });
      await new Promise<void>((resolveListen, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', resolveListen); });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback port');
      const origin = `https://127.0.0.1:${address.port}`;
      // Negative controls prove neither chain validation nor hostname checking is disabled.
      await expect(probe(origin)).rejects.toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
      // Force a hostname mismatch while connecting to the same IPv4 endpoint.
      await expect(new Promise<void>((resolveProbe, reject) => {
        const req = httpsRequest(origin, { ca, servername: 'wrong.invalid', rejectUnauthorized: true }, res => { res.resume(); res.on('end', resolveProbe); });
        req.on('error', reject); req.end();
      })).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
      vi.stubGlobal('fetch', localFetch(origin, ca));
      const userData = join(root, 'userData');
      mkdirSync(userData);
      const db = join(userData, 'test.sqlite');
      const secrets = new SecretStore({ isEncryptionAvailable: () => false, encryptString: () => { throw new Error('unavailable'); }, decryptString: () => { throw new Error('unavailable'); } }, join(userData, 'secret'));
      secrets.set('test-key');
      store = new SqliteStore(db);
      backend = new DesktopBackend(store, secrets, join(userData, 'settings.json'));
      backend.setSettings({ baseURL: `${origin}/v1`, model: 'deepseek-chat' });
      sessionId = (await backend.createSession(workspace)).id;
      const events: AppEvent[] = [];
      task = backend.sendMessage(sessionId, 'Please update the note', '00000000-0000-4000-8000-000000000001', event => events.push(event));
      await vi.waitFor(() => expect(events.some(event => event.type === 'approval')).toBe(true), { timeout: 5000 });
      const event = events.find(event => event.type === 'approval');
      if (!event || event.type !== 'approval') throw new Error('Approval missing');
      expect(readFileSync(join(workspace, 'note.txt'), 'utf8')).toBe('original');
      await backend.respondToApproval(event.proposal.id, approved);
      await task; task = undefined;
      expect(readFileSync(join(workspace, 'note.txt'), 'utf8')).toBe(approved ? 'updated' : 'original');
      expect(events.at(-1)).toMatchObject({ type: 'task_result', status: 'completed' });
      expect(events.find(e => e.type === 'approval_result')).toMatchObject({ proposal: { status: approved ? 'approved' : 'rejected' } });
      expect(requests).toHaveLength(3);
      expect(requests.every(r => r.url === '/v1/chat/completions' && r.authorization === 'Bearer test-key' && r.body.stream === true)).toBe(true);
      expect(JSON.parse(requests[1].body.messages.at(-1).content)).toEqual({ ok: true, value: { content: 'original', offset: 0, nextOffset: null, truncated: false, version: '0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5' } });
      expect(JSON.parse(requests[2].body.messages.at(-1).content)).toMatchObject(approved ? { ok: true, value: { status: 'approved', path: 'note.txt' } } : { ok: false, error: { code: 'rejected' } });
      await backend.close(); backend = undefined; store = undefined;
      const reopened = new SqliteStore(db);
      try {
        expect(reopened.listMessages(sessionId).map(m => [m.role, m.content])).toEqual([['user', 'Please update the note'], ['assistant', 'Finished.']]);
        expect(reopened.listToolCalls(sessionId).map(c => [c.name, c.status])).toEqual([['read_file', 'succeeded'], ['propose_file_change', approved ? 'succeeded' : 'failed']]);
        expect(reopened.listApprovals(sessionId)).toMatchObject([{ status: approved ? 'approved' : 'rejected' }]);
      } finally { reopened.close(); }
    } finally {
      try {
        try {
          if (task && backend && sessionId) {
            try { await backend.stopTask(sessionId); }
            finally { await task; }
          }
        } finally {
          if (backend) await backend.close();
          else if (store) store.close();
        }
      } finally {
        try {
          if (server?.listening) await new Promise<void>((resolveClose, reject) => server!.close(error => error ? reject(error) : resolveClose()));
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }, 15000);
});
