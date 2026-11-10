import { normalizeBaseURL } from '../app/model-config';
import { SafeAppError } from '../ipc/register';

/** Fetch an OpenAI-compatible model list without exposing upstream errors or credentials. */
export async function discoverModels(input: { baseURL: string; apiKey: string }): Promise<string[]> {
  const baseURL = normalizeBaseURL(input.baseURL);
  const key = input.apiKey.trim();
  if (!key || key.length > 4096 || /[\r\n]/.test(key) || baseURL.includes(key)) throw new SafeAppError('请填写有效的 API Key。');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`${baseURL}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: controller.signal, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new SafeAppError('读取模型失败：API Key 无效或没有访问权限。');
      throw new SafeAppError(`读取模型失败（HTTP ${response.status}），可检查地址或手动填写模型。`);
    }
    if (!response.body) throw new SafeAppError('模型列表响应无效，请手动填写模型。');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 2 * 1024 * 1024) throw new SafeAppError('模型列表过大，请手动填写模型。');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const result: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!result || typeof result !== 'object' || !Array.isArray((result as { data?: unknown }).data)) throw new SafeAppError('模型列表响应无效，请手动填写模型。');
    const ids = (result as { data: unknown[] }).data.flatMap(item => {
      const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : null;
      return typeof id === 'string' && id.trim() === id && id.length > 0 && id.length <= 200 && !id.includes(key) ? [id] : [];
    });
    return [...new Set(ids)].slice(0, 2000);
  } catch (error) {
    if (error instanceof SafeAppError) throw error;
    throw new SafeAppError(controller.signal.aborted ? '读取模型超时，请检查网络或手动填写模型。' : '读取模型失败，请检查网络和 API 地址，或手动填写模型。');
  } finally { clearTimeout(timer); controller.abort(); }
}
