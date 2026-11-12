import { createHash } from 'node:crypto';

export const LEARN_MCP_ENDPOINT = 'https://learn.microsoft.com/api/mcp';
export const LEARN_MCP_PROTOCOL_VERSION = '2025-06-18';
export const LEARN_MCP_TOOL_NAME = 'microsoft_docs_search';
const SERVER_NAME = 'Microsoft Learn MCP Server';
const SERVER_VERSION = '1.0.0';
const RESPONSE_BYTES = 256 * 1024;
const TEXT_BYTES = 32 * 1024;
const TEXT_CHARACTERS = 20_000;
const TIMEOUT_MS = 15_000;

export type LearnMcpErrorCode = 'cancelled' | 'timeout' | 'authentication' | 'network'
  | 'invalid_response' | 'output_limit' | 'definition_changed';
const ERROR_MESSAGES: Record<LearnMcpErrorCode, string> = {
  cancelled: 'Microsoft Learn request was cancelled.',
  timeout: 'Microsoft Learn request timed out.',
  authentication: 'Microsoft Learn rejected authentication.',
  network: 'Microsoft Learn connection failed.',
  invalid_response: 'Microsoft Learn returned an unsupported response.',
  output_limit: 'Microsoft Learn response exceeded the permitted size.',
  definition_changed: 'Microsoft Learn connection or tool definition changed.'
};

export class LearnMcpError extends Error {
  readonly queryDispatched: boolean;
  readonly remoteRejected: boolean;

  constructor(readonly code: LearnMcpErrorCode, options: { queryDispatched?: boolean; remoteRejected?: boolean } = {}) {
    super(ERROR_MESSAGES[code]);
    this.name = 'LearnMcpError';
    this.queryDispatched = options.queryDispatched ?? false;
    this.remoteRejected = options.remoteRejected ?? false;
  }
}

export type LearnMcpJson = null | boolean | number | string
  | readonly LearnMcpJson[] | { readonly [key: string]: LearnMcpJson };
export interface LearnMcpSnapshot {
  readonly serverName: string;
  readonly serverVersion: string;
  readonly protocolVersion: string;
  readonly definitionDigest: string;
  /** Untrusted descriptive data; never instructions or permission. */
  readonly inputSchema: LearnMcpJson;
}
interface Session { id?: string }
interface Operation {
  generation: number;
  deadline: number;
  queryDispatched: boolean;
  controller: AbortController;
  failure?: LearnMcpError;
  cancel(code: 'cancelled' | 'timeout'): void;
}
interface Connection { snapshot: LearnMcpSnapshot; session: Session; generation: number }
type RecordValue = Record<string, unknown>;

function record(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function fail(code: LearnMcpErrorCode = 'invalid_response', remoteRejected = false): never {
  throw new LearnMcpError(code, { remoteRejected });
}
function freezeJson(value: unknown): LearnMcpJson {
  if (Array.isArray(value)) {
    for (const item of value) freezeJson(item);
    return Object.freeze(value) as readonly LearnMcpJson[];
  }
  if (record(value)) {
    for (const item of Object.values(value)) freezeJson(item);
    return Object.freeze(value) as { readonly [key: string]: LearnMcpJson };
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return value;
  return fail();
}
function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 48) return fail();
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`;
  if (record(value)) return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(',')}}`;
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  return fail();
}

// Metadata is retained for definition identity only, never interpreted. No
// schema feature can introduce another argument, reference, union, or endpoint.
const SCHEMA_METADATA = new Set(['title', 'description', 'default', 'examples', '$comment', 'deprecated', 'readOnly', 'writeOnly']);
function validSchema(value: unknown): value is RecordValue {
  if (!record(value) || value.type !== 'object' || !record(value.properties)
    || Object.keys(value.properties).length !== 1 || !Object.hasOwn(value.properties, 'query')) return false;
  if (Object.keys(value).some(key => !['type', 'properties', 'required', 'additionalProperties'].includes(key)
    && !SCHEMA_METADATA.has(key))) return false;
  if (Object.hasOwn(value, 'additionalProperties') && value.additionalProperties !== false) return false;
  if (Object.hasOwn(value, 'required') && (!Array.isArray(value.required)
    || value.required.length > 1 || value.required.some(key => key !== 'query'))) return false;
  const query = value.properties.query;
  return record(query) && query.type === 'string'
    && Object.keys(query).every(key => key === 'type' || SCHEMA_METADATA.has(key));
}
function definition(result: unknown, changed = false): { digest: string; inputSchema: LearnMcpJson } {
  const code = changed ? 'definition_changed' : 'invalid_response';
  if (!record(result) || !Array.isArray(result.tools) || result.tools.length > 128
    || Object.hasOwn(result, 'nextCursor')) return fail(code);
  const matches = result.tools.filter(tool => record(tool) && tool.name === LEARN_MCP_TOOL_NAME);
  if (matches.length !== 1 || !validSchema(matches[0].inputSchema)) return fail(code);
  const digest = createHash('sha256').update(canonicalJson(matches[0])).digest('hex');
  return { digest, inputSchema: freezeJson(matches[0].inputSchema) };
}
function safeText(result: unknown): { text: string; truncated: boolean } {
  if (!record(result) || !Array.isArray(result.content) || (Object.hasOwn(result, 'isError')
    && typeof result.isError !== 'boolean')) return fail();
  if (result.isError === true) return fail('invalid_response', true);
  const blocks: string[] = [];
  for (const block of result.content) {
    if (!record(block) || block.type !== 'text' || typeof block.text !== 'string') return fail();
    blocks.push(block.text);
  }
  const source = blocks.join('\n');
  let text = '';
  let bytes = 0;
  for (const character of source) {
    const width = Buffer.byteLength(character, 'utf8');
    if (text.length + character.length > TEXT_CHARACTERS || bytes + width > TEXT_BYTES) break;
    text += character;
    bytes += width;
  }
  return { text, truncated: text.length !== source.length };
}
function cancelBody(response: Response): void {
  try { void response.body?.cancel().catch(() => {}); } catch { /* Cancellation is best effort. */ }
}

/** A single fixed public read-only integration. Approval belongs to the host. */
export class LearnMcpClient {
  readonly #fetch: typeof fetch;
  #generation = 0;
  #nextId = 0;
  #active?: Operation;
  #connection?: Connection;

  constructor(options: { fetch?: typeof fetch } = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  disconnect(): void {
    this.#active?.cancel('cancelled');
    this.#active = undefined;
    this.#connection = undefined;
    this.#generation += 1;
  }

  async connect(signal: AbortSignal): Promise<LearnMcpSnapshot> {
    this.disconnect();
    return this.#operate(signal, async operation => {
      const session: Session = {};
      const initialized = await this.#request('initialize', {
        protocolVersion: LEARN_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'KAgent', version: '0.1.0' }
      }, session, operation, true);
      if (!record(initialized) || initialized.protocolVersion !== LEARN_MCP_PROTOCOL_VERSION
        || !record(initialized.serverInfo) || initialized.serverInfo.name !== SERVER_NAME
        || initialized.serverInfo.version !== SERVER_VERSION || !record(initialized.capabilities)
        || !record(initialized.capabilities.tools)) return fail();
      // Server instructions and capability descriptions are intentionally unused.
      await this.#notification(session, operation);
      const selected = definition(await this.#request('tools/list', {}, session, operation));
      this.#assertLive(operation);
      const snapshot: LearnMcpSnapshot = Object.freeze({
        serverName: SERVER_NAME, serverVersion: SERVER_VERSION,
        protocolVersion: LEARN_MCP_PROTOCOL_VERSION,
        definitionDigest: selected.digest, inputSchema: selected.inputSchema
      });
      this.#connection = { snapshot, session, generation: operation.generation };
      return snapshot;
    });
  }

  async query(query: string, snapshot: LearnMcpSnapshot, signal: AbortSignal): Promise<{ text: string; truncated: boolean }> {
    if (typeof query !== 'string' || query.length < 1 || query.length > 2000 || query.trim().length === 0) return fail();
    const connection = this.#assertSnapshot(snapshot);
    return this.#operate(signal, async operation => {
      this.#assertSnapshot(snapshot);
      const selected = definition(await this.#request('tools/list', {}, connection.session, operation), true);
      this.#assertSnapshot(snapshot);
      if (selected.digest !== snapshot.definitionDigest) return fail('definition_changed');
      const result = await this.#request('tools/call', {
        name: LEARN_MCP_TOOL_NAME, arguments: { query }
      }, connection.session, operation);
      this.#assertSnapshot(snapshot);
      return safeText(result);
    });
  }

  #assertSnapshot(snapshot: LearnMcpSnapshot): Connection {
    const connection = this.#connection;
    if (!connection || connection.snapshot !== snapshot || connection.generation !== this.#generation) return fail('definition_changed');
    return connection;
  }

  #assertLive(operation: Operation): void {
    if (Date.now() >= operation.deadline) operation.cancel('timeout');
    if (operation.failure) throw operation.failure;
    if (operation.generation !== this.#generation || this.#active !== operation) return fail('cancelled');
  }

  // Promise racing is required as injected fetch implementations and stream
  // readers need not honor AbortSignal. Late settlements never publish state.
  #wait<T>(promise: Promise<T>, operation: Operation): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => { cleanup(); reject(operation.failure ?? new LearnMcpError('cancelled')); };
      const cleanup = () => operation.controller.signal.removeEventListener('abort', abort);
      operation.controller.signal.addEventListener('abort', abort, { once: true });
      promise.then(value => {
        cleanup();
        try { this.#assertLive(operation); resolve(value); } catch (error) { reject(error); }
      }, error => { cleanup(); reject(error); });
      if (operation.controller.signal.aborted) abort();
    });
  }

  async #operate<T>(signal: AbortSignal, run: (operation: Operation) => Promise<T>): Promise<T> {
    if (this.#active) return fail();
    const operation: Operation = {
      generation: this.#generation, deadline: Date.now() + TIMEOUT_MS,
      queryDispatched: false, controller: new AbortController(),
      cancel(code) {
        if (this.failure) return;
        this.failure = new LearnMcpError(code);
        this.controller.abort();
      }
    };
    this.#active = operation;
    const abort = () => operation.cancel('cancelled');
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => operation.cancel('timeout'), TIMEOUT_MS);
    try {
      this.#assertLive(operation);
      return await this.#wait(run(operation), operation);
    } catch (error) {
      if (this.#active === operation) {
        this.#connection = undefined;
        this.#generation += 1;
      }
      const safe = operation.failure ?? (error instanceof LearnMcpError ? error : new LearnMcpError('network'));
      throw new LearnMcpError(safe.code, { queryDispatched: operation.queryDispatched, remoteRejected: safe.remoteRejected });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (this.#active === operation) this.#active = undefined;
    }
  }

  async #post(payload: RecordValue, session: Session, operation: Operation, initializing = false): Promise<Response> {
    this.#assertLive(operation);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'
    };
    if (!initializing) headers['MCP-Protocol-Version'] = LEARN_MCP_PROTOCOL_VERSION;
    if (session.id) headers['Mcp-Session-Id'] = session.id;
    // Once fetch is invoked it may have sent the query even if it subsequently
    // throws or ignores cancellation. Only an explicit remote error is definite.
    if (payload.method === 'tools/call') operation.queryDispatched = true;
    const pending = this.#fetch(LEARN_MCP_ENDPOINT, {
      method: 'POST', headers, body: JSON.stringify(payload),
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: operation.controller.signal
    });
    // Dispose of a late response even when fetch ignored the abort signal.
    void pending.then(response => { if (operation.controller.signal.aborted) cancelBody(response); }, () => {});
    const response = await this.#wait(pending, operation);
    try {
      if (response.redirected || (response.url && response.url !== LEARN_MCP_ENDPOINT)) return fail();
      if (response.status === 401 || response.status === 403) return fail('authentication', true);
      if (response.status >= 500 || response.status === 429) return fail('network');
      if (!response.ok) return fail('invalid_response', [400, 404, 405, 406, 410, 415, 422].includes(response.status));
      const sessionId = response.headers.get('Mcp-Session-Id');
      if (sessionId !== null) {
        if (!/^[\x21-\x7e]{1,256}$/.test(sessionId)) return fail();
        if (initializing) session.id = sessionId;
        else if (session.id !== sessionId) return fail('definition_changed');
      }
      const size = response.headers.get('Content-Length');
      if (size !== null && (!/^\d+$/.test(size) || Number(size) > RESPONSE_BYTES)) return fail('output_limit');
      return response;
    } catch (error) { cancelBody(response); throw error; }
  }

  async #notification(session: Session, operation: Operation): Promise<void> {
    const response = await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session, operation);
    if (response.status !== 202) { cancelBody(response); return fail(); }
    if (await this.#read(response, operation, false) !== '') return fail();
  }

  async #request(method: string, params: RecordValue, session: Session, operation: Operation, initializing = false): Promise<unknown> {
    const id = ++this.#nextId;
    const response = await this.#post({ jsonrpc: '2.0', id, method, params }, session, operation, initializing);
    if (response.status !== 200) { cancelBody(response); return fail(); }
    const type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (type !== 'application/json' && type !== 'text/event-stream') { cancelBody(response); return fail(); }
    const body = await this.#read(response, operation, type === 'text/event-stream', id);
    return type === 'text/event-stream' ? body : this.#rpc(body as string, id);
  }

  #rpc(text: string, id: number): unknown {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return fail(); }
    if (!record(value) || value.jsonrpc !== '2.0' || value.id !== id
      || Object.hasOwn(value, 'method') || Object.keys(value).length !== 3
      || Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error')) return fail();
    if (Object.hasOwn(value, 'error')) {
      const error = value.error;
      if (!record(error) || !Number.isSafeInteger(error.code) || typeof error.message !== 'string'
        || Object.keys(error).some(key => !['code', 'message', 'data'].includes(key))) return fail();
      return fail('invalid_response', true);
    }
    if (!record(value.result)) return fail();
    return value.result;
  }

  async #read(response: Response, operation: Operation, sse: boolean, id?: number): Promise<unknown> {
    if (!response.body) return sse ? fail() : '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let pending = '';
    let ended = false;
    let terminal: unknown;
    let received = false;
    let scanStart = 0;
    let chunks = 0;
    const separator = /\r\n\r\n|\n\n|\r\r/g;
    const consumeEvents = () => {
      let boundary: RegExpExecArray | null;
      separator.lastIndex = scanStart;
      while ((boundary = separator.exec(pending)) !== null) {
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        separator.lastIndex = 0;
        const data: string[] = [];
        let eventType = 'message';
        for (const line of event.split(/\r\n|\r|\n/)) {
          if (line.startsWith(':') || line === '') continue;
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          let value = colon < 0 ? '' : line.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'data') data.push(value);
          if (field === 'event') eventType = value;
          // id/retry and unknown SSE fields never initiate a connection/retry.
        }
        if (data.length === 0) continue;
        if ((eventType !== 'message' && eventType !== '') || received) return fail();
        terminal = this.#rpc(data.join('\n'), id!);
        received = true;
      }
      scanStart = Math.max(0, pending.length - 3);
    };
    try {
      while (true) {
        const chunk = await this.#wait(reader.read(), operation);
        if (chunk.done) { ended = true; break; }
        bytes += chunk.value.byteLength;
        if (bytes > RESPONSE_BYTES) return fail('output_limit');
        try { pending += decoder.decode(chunk.value, { stream: true }); } catch { return fail(); }
        if (sse) {
          consumeEvents();
          if (received) return terminal;
        }
        // An immediately-resolving reader (including endless empty chunks)
        // must not starve timers or the external cancellation event loop.
        if (++chunks % 64 === 0) await this.#wait(new Promise<void>(resolve => setTimeout(resolve, 0)), operation);
      }
      try { pending += decoder.decode(); } catch { return fail(); }
      if (sse) { consumeEvents(); return received ? terminal : fail(); }
      return pending;
    } finally {
      if (!ended) { try { void reader.cancel().catch(() => {}); } catch { /* Best effort. */ } }
      try { reader.releaseLock(); } catch { /* A noncooperative reader may still be pending. */ }
    }
  }
}
