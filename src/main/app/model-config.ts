import { randomUUID } from 'node:crypto';
import { lstatSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { SecretDecryptionError, SecretStorageUnavailableError, SecretStore, type SafeStorageAdapter, type SecretStorageMode } from '../security/secret-store';
import { SafeAppError } from '../ipc/register';
import type { KeyStatus, ModelConfig, ModelProfile, ModelProfileInput, ReasoningEffort, ReasoningEffortFormat } from '../../shared/api';
import { REASONING_EFFORTS } from '../../shared/api';

/** Persisted shape. keyId names the encrypted key file; '' is the pre-multi-model secret.bin.
 *  Effort fields are optional and only written when non-default, so a profile
 *  that never opted into reasoning stays byte-compatible with older builds. */
export interface StoredProfile {
  id: string;
  keyId: string;
  name: string;
  baseURL: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  effortFormat?: ReasoningEffortFormat;
}
export interface ConfigDocument {
  version: 1;
  defaultProfileId: string | null;
  profiles: StoredProfile[];
}

/** Credentials plus target, resolved in the main process. Never returned over IPC or logged. */
export interface ResolvedModel {
  baseURL: string; model: string; apiKey: string; profileId: string;
  reasoningEffort: ReasoningEffort; effortFormat: ReasoningEffortFormat;
}

const uuid = z.string().uuid();
const MAX_PROFILES = 20;
const uuidText = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Stable id for the imported legacy profile. The import lives in memory until the
 * first commit, so a random id would change on every launch and break sessions
 * that snapshotted it before any settings were saved.
 */
const LEGACY_PROFILE_ID = '00000000-0000-4000-8000-000000000001';

const storedProfile = z.object({
  id: uuid,
  keyId: z.union([z.literal(''), uuid]),
  name: z.string().trim().min(1).max(80),
  baseURL: z.string().min(1).max(2048),
  model: z.string().trim().min(1).max(200),
  reasoningEffort: z.enum(REASONING_EFFORTS as [ReasoningEffort, ...ReasoningEffort[]]).optional(),
  effortFormat: z.enum(['flat', 'nested']).optional(),
}).strict();
const documentSchema = z.object({
  version: z.literal(1),
  defaultProfileId: uuid.nullable(),
  profiles: z.array(storedProfile).max(MAX_PROFILES),
}).strict();

/** Only HTTPS endpoints without embedded credentials, query or fragment. */
export function normalizeBaseURL(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new SafeAppError('模型服务地址无效。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SafeAppError('模型服务地址必须为不含凭据、查询或片段的 HTTPS 地址。');
  }
  const normalized = url.toString().replace(/\/$/, '');
  if (normalized.length > 2048) throw new SafeAppError('模型服务地址过长。');
  return normalized;
}

function parseDocument(bytes: Buffer): ConfigDocument {
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('invalid'); }
  const doc = documentSchema.parse(raw);
  const ids = new Set<string>();
  const keyIds = new Set<string>();
  for (const profile of doc.profiles) {
    if (ids.has(profile.id)) throw new Error('duplicate id');
    ids.add(profile.id);
    if (profile.keyId !== '') {
      if (keyIds.has(profile.keyId)) throw new Error('duplicate keyId');
      keyIds.add(profile.keyId);
    }
    // Reject non-canonical or unsafe endpoints even if the shape looks valid.
    if (profile.baseURL !== normalizeBaseURL(profile.baseURL)) throw new Error('non-canonical baseURL');
  }
  if (doc.defaultProfileId !== null && !ids.has(doc.defaultProfileId)) throw new Error('dangling default');
  return doc;
}

function readLegacy(bytes: Buffer): ConfigDocument | undefined {
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString('utf8')); } catch { return undefined; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { baseURL, model } = raw as Record<string, unknown>;
  if (typeof baseURL !== 'string' || typeof model !== 'string' || !model.trim() || model.length > 200 || baseURL.length > 2048) return undefined;
  let normalized: string;
  try { normalized = normalizeBaseURL(baseURL); } catch { return undefined; }
  return { version: 1, defaultProfileId: LEGACY_PROFILE_ID, profiles: [{ id: LEGACY_PROFILE_ID, keyId: '', name: '默认模型', baseURL: normalized, model: model.trim() }] };
}

/**
 * Owns model-profiles.json. Writes are atomic and exclusive; a corrupt document
 * is backed up byte-for-byte before any replacement, mirroring settings.json policy.
 */
export class ModelConfigStore {
  private document: ConfigDocument = { version: 1, defaultProfileId: null, profiles: [] };
  private state: 'valid' | 'missing' | 'corrupt' = 'missing';
  private corruptOriginal: Buffer | undefined;
  /** The document was imported from legacy settings.json and not yet written to disk. */
  private imported = false;

  constructor(private readonly path: string, private readonly legacyPath: string) {
    let bytes: Buffer;
    try { bytes = readFileSync(this.path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        const legacy = readLegacy(readFileSync(this.legacyPath));
        if (legacy) { this.document = legacy; this.state = 'valid'; this.imported = true; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return;
    }
    try {
      this.document = parseDocument(bytes);
      this.state = 'valid';
    } catch {
      // Keep the exact bytes for a verifiable backup; do not guess at partial data.
      this.state = 'corrupt';
      this.corruptOriginal = bytes;
    }
  }

  status(): 'valid' | 'missing' | 'corrupt' { return this.state; }
  snapshot(): ConfigDocument {
    return { version: 1, defaultProfileId: this.document.defaultProfileId, profiles: this.document.profiles.map(p => ({ ...p })) };
  }

  commit(next: ConfigDocument): void {
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      if (this.state === 'corrupt') {
        const before = lstatSync(this.path);
        if (!before.isFile() || !this.corruptOriginal?.equals(readFileSync(this.path))) throw new Error('Config changed during recovery');
        const backup = `${this.path}.${randomUUID()}.corrupt`;
        writeFileSync(backup, this.corruptOriginal, { flag: 'wx', mode: 0o600 });
        const current = lstatSync(this.path);
        if (!current.isFile() || before.dev !== current.dev || before.ino !== current.ino || !this.corruptOriginal.equals(readFileSync(this.path)) || !this.corruptOriginal.equals(readFileSync(backup))) throw new Error('Config changed during recovery');
      }
      if (this.state === 'missing' || this.imported) {
        // Exclusive creation: never overwrite a document that appeared after startup.
        linkSync(tmp, this.path);
      } else {
        renameSync(tmp, this.path);
        renamed = true;
      }
      this.document = next;
      this.state = 'valid';
      this.imported = false;
      this.corruptOriginal = undefined;
    } finally {
      if (!renamed) { try { unlinkSync(tmp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
    }
  }
}

/** One encrypted file per profile. The empty keyId addresses the legacy secret.bin. */
export class ProfileSecrets {
  private readonly stores = new Map<string, SecretStore>();
  constructor(private readonly safeStorage: SafeStorageAdapter, private readonly directory: string, private readonly legacyFile: string) {}

  private store(keyId: string): SecretStore {
    if (keyId !== '' && !uuidText.test(keyId)) throw new Error('Invalid key id');
    let store = this.stores.get(keyId);
    if (!store) {
      store = new SecretStore(this.safeStorage, keyId === '' ? this.legacyFile : join(this.directory, `secret-${keyId}.bin`));
      this.stores.set(keyId, store);
    }
    return store;
  }
  get(keyId: string): string | undefined { return this.store(keyId).get(); }
  set(keyId: string, secret: string): SecretStorageMode { return this.store(keyId).set(secret); }
  delete(keyId: string): void { this.store(keyId).delete(); }
  status(keyId: string): { hasApiKey: boolean; keyStatus: KeyStatus } {
    try {
      return this.get(keyId) ? { hasApiKey: true, keyStatus: 'available' } : { hasApiKey: false, keyStatus: 'missing' };
    } catch (error) {
      if (error instanceof SecretDecryptionError) return { hasApiKey: true, keyStatus: 'unreadable' };
      if (error instanceof SecretStorageUnavailableError) return { hasApiKey: true, keyStatus: 'dormant' };
      throw error;
    }
  }
  mode(): SecretStorageMode {
    if (this.safeStorage.isEncryptionAvailable() && ![...this.stores.values()].some(store => store.mode() === 'memory-only')) return 'encrypted';
    return 'memory-only';
  }
}

/**
 * Facade for the IPC/service layer. list() returns a redacted projection only;
 * resolve() is the single place where a credential is read, and its result must
 * stay in the main process.
 */
export class ModelRegistry {
  constructor(
    private readonly config: ModelConfigStore,
    private readonly secrets: ProfileSecrets,
    private readonly sessionProfile: (sessionId: string) => string | null,
    private readonly onRemoved: (profileId: string) => void = () => {},
  ) {}

  list(): ModelConfig {
    const doc = this.config.snapshot();
    return {
      profiles: doc.profiles.map((profile): ModelProfile => ({ id: profile.id, name: profile.name, baseURL: profile.baseURL, model: profile.model,
        reasoningEffort: profile.reasoningEffort ?? 'auto', effortFormat: profile.effortFormat ?? 'flat',
        ...this.secrets.status(profile.keyId) })),
      defaultProfileId: doc.defaultProfileId,
      storageMode: this.secrets.mode(),
      configStatus: this.config.status() === 'missing' ? 'fresh' : this.config.status() === 'corrupt' ? 'corrupt' : 'valid',
    };
  }
  defaultId(): string | null { return this.config.snapshot().defaultProfileId; }
  hasProfile(id: string): boolean { return this.config.snapshot().profiles.some(profile => profile.id === id); }

  /** Redacted: never includes a key. Throws SafeAppError for any unusable state. */
  resolve(profileId: string | null): ResolvedModel {
    if (this.config.status() === 'corrupt') throw new SafeAppError('模型配置损坏，请在「模型设置」中重新保存或删除后重建。');
    const doc = this.config.snapshot();
    const id = profileId ?? doc.defaultProfileId;
    if (!id) throw new SafeAppError('尚未配置模型，请在「模型设置」中添加一个模型配置。');
    const profile = doc.profiles.find(item => item.id === id);
    if (!profile) throw new SafeAppError('该会话选择的模型配置已不存在，请在会话中重新选择模型。');
    let key: string | undefined;
    try { key = this.secrets.get(profile.keyId); }
    catch (error) {
      // Static text only: never surface a path, exception detail or credential.
      if (error instanceof SecretDecryptionError) throw new SafeAppError('无法解密该模型配置的密钥，请在「模型设置」中重新输入。');
      if (error instanceof SecretStorageUnavailableError) throw new SafeAppError('该模型配置的密钥暂时不可用，请在「模型设置」中重新输入。');
      throw new SafeAppError('读取该模型配置的密钥失败，请重试或重新输入密钥。');
    }
    if (!key) throw new SafeAppError('该模型配置尚未设置密钥，请在「模型设置」中输入。');
    return { baseURL: profile.baseURL, model: profile.model, apiKey: key, profileId: profile.id,
      reasoningEffort: profile.reasoningEffort ?? 'auto', effortFormat: profile.effortFormat ?? 'flat' };
  }
  resolveForSession(sessionId: string): ResolvedModel { return this.resolve(this.sessionProfile(sessionId)); }

  save(input: ModelProfileInput): ModelConfig {
    const name = input.name.trim();
    const model = input.model.trim();
    if (!name || name.length > 80) throw new SafeAppError('请填写配置名称（1–80 个字符）。');
    if (!model || model.length > 200) throw new SafeAppError('请填写模型名称（1–200 个字符）。');
    const baseURL = normalizeBaseURL(input.baseURL);
    if (input.apiKey !== undefined && input.apiKey.length > 4096) throw new SafeAppError('密钥过长。');

    const doc = this.config.snapshot();
    const existing = input.id === undefined ? undefined : doc.profiles.find(profile => profile.id === input.id);
    if (input.id !== undefined && !existing) throw new SafeAppError('要编辑的模型配置不存在，请刷新设置后重试。');
    if (!existing && doc.profiles.length >= MAX_PROFILES) throw new SafeAppError(`最多只能保存 ${MAX_PROFILES} 个模型配置。`);

    // An existing credential may be sent to baseURL. Reject any endpoint/name that
    // contains a key literal (URL normalization can hide it from the raw input).
    let existingSecret: string | undefined;
    if (existing) {
      try { existingSecret = this.secrets.get(existing.keyId); }
      catch (error) {
        if (!(error instanceof SecretDecryptionError || error instanceof SecretStorageUnavailableError) || input.apiKey === undefined) throw new SafeAppError('现有密钥状态不可用，请重新输入密钥后再保存。');
      }
    }
    for (const secret of [existingSecret, input.apiKey]) {
      if (secret && (baseURL.includes(secret) || input.baseURL.includes(secret) || name.includes(secret) || model.includes(secret))) {
        throw new SafeAppError('模型地址、配置名称和模型名称不能包含密钥。');
      }
    }

    // Only the destination host matters for credential exposure; changing the model
    // id is a request-body field and does not require re-entering the key.
    const targetChanged = !existing || existing.baseURL !== baseURL;
    if (targetChanged && input.apiKey === undefined) throw new SafeAppError('更改模型地址时，请重新输入密钥或明确清除密钥。');

    const id = existing?.id ?? randomUUID();
    const keyId = existing?.keyId ?? id;
    // Preserve the stored effort when a caller edits only the endpoint fields.
    // Defaults are omitted from the document so old builds still read it.
    const effort = input.reasoningEffort ?? existing?.reasoningEffort ?? 'auto';
    const format = input.effortFormat ?? existing?.effortFormat ?? 'flat';
    if (!REASONING_EFFORTS.includes(effort)) throw new SafeAppError('无效的推理强度。');
    if (format !== 'flat' && format !== 'nested') throw new SafeAppError('无效的推理强度参数格式。');
    const profile: StoredProfile = { id, keyId, name, baseURL, model,
      ...(effort !== 'auto' ? { reasoningEffort: effort } : {}),
      ...(format !== 'flat' ? { effortFormat: format } : {}) };
    const profiles = existing ? doc.profiles.map(item => item.id === id ? profile : item) : [...doc.profiles, profile];
    const next: ConfigDocument = {
      version: 1,
      defaultProfileId: doc.defaultProfileId ?? id,
      profiles,
    };

    // Fail closed: remove the old credential before committing the new target,
    // and only install a new key after the target is durably written.
    if (input.apiKey !== undefined) {
      try { this.secrets.delete(keyId); }
      catch { throw new SafeAppError('清除旧密钥失败或状态未知，设置未继续更新；请检查密钥状态并重新输入或清除。'); }
    }
    try { this.config.commit(next); }
    catch { throw new SafeAppError(input.apiKey !== undefined ? '模型配置保存失败或状态未知，旧密钥可能已清除；请检查配置并重新输入密钥。' : '模型配置保存失败或状态未知，请检查配置。'); }
    if (input.apiKey) {
      try { this.secrets.set(keyId, input.apiKey); }
      catch { throw new SafeAppError('模型配置已保存，但密钥更新失败或状态未知；请检查并重新输入密钥。'); }
    }
    return this.list();
  }

  remove(id: string): ModelConfig {
    const doc = this.config.snapshot();
    const profile = doc.profiles.find(item => item.id === id);
    if (!profile) throw new SafeAppError('要删除的模型配置不存在。');
    try { this.secrets.delete(profile.keyId); }
    catch { throw new SafeAppError('删除该配置的密钥失败或状态未知，配置未删除；请重试。'); }
    const profiles = doc.profiles.filter(item => item.id !== id);
    try { this.config.commit({ version: 1, defaultProfileId: doc.defaultProfileId === id ? (profiles[0]?.id ?? null) : doc.defaultProfileId, profiles }); }
    catch { throw new SafeAppError('模型配置删除失败或状态未知，密钥可能已清除；请检查配置。'); }
    // Sessions that named this profile fall back to the current default instead of
    // silently pointing at a different provider.
    this.onRemoved(id);
    return this.list();
  }

  setDefault(id: string): ModelConfig {
    const doc = this.config.snapshot();
    if (!doc.profiles.some(profile => profile.id === id)) throw new SafeAppError('要设为默认的模型配置不存在。');
    try { this.config.commit({ ...doc, defaultProfileId: id }); }
    catch { throw new SafeAppError('默认模型设置保存失败，请重试。'); }
    return this.list();
  }
}
