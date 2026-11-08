import { app, safeStorage } from 'electron';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ModelConfigStore, ModelRegistry, ProfileSecrets } from '../../src/main/app/model-config';
import { DeepSeekProvider, ProviderError } from '../../src/main/providers/deepseek';
import { probeToolCalls } from '../../src/main/providers/capabilities';

/** No project text or tool execution: checks only whether the configured model emits a valid tool call. */
async function main(): Promise<void> {
  const directory = process.argv[2];
  if (!directory || !path.isAbsolute(directory)) throw new Error('Missing profile directory');
  // Adopt the profile's Local State (safeStorage key material) via a scratch
  // userData; the profile directory itself is only ever read.
  const keyring = path.join(__dirname, 'keyring-scratch');
  rmSync(keyring, { recursive: true, force: true });
  mkdirSync(keyring, { recursive: true });
  try { copyFileSync(path.join(directory, 'Local State'), path.join(keyring, 'Local State')); }
  catch { /* Fresh profile has no key material; resolution fails closed below. */ }
  app.setPath('userData', keyring);
  await app.whenReady();
  const config = new ModelConfigStore(path.join(directory, 'model-profiles.json'), path.join(directory, 'settings.json'));
  const secrets = new ProfileSecrets(safeStorage, directory, path.join(directory, 'secret.bin'));
  const { model, baseURL, apiKey } = new ModelRegistry(config, secrets, () => null).resolve(null);
  const started = Date.now();
  const provider = new DeepSeekProvider({ apiKey, model, baseURL, timeoutMs: 20_000 });
  const toolCalls = await probeToolCalls(provider);
  process.stdout.write(JSON.stringify({ model, endpoint: new URL(baseURL).host,
    toolCalls, elapsedMs: Date.now() - started }) + '\n');
}
void main().then(() => app.exit(0), error => {
  const message = error instanceof Error ? error.message : '';
  const code = message.includes('无法解密该模型配置的密钥') ? 'model_key_unreadable'
    : message.includes('该模型配置尚未设置密钥') ? 'model_key_missing'
      : message.includes('尚未配置模型') ? 'model_configuration_missing'
        : error instanceof ProviderError ? error.code : error instanceof Error ? error.name : 'unknown';
  process.stdout.write(JSON.stringify({ status: 'unavailable', errorCode: code }) + '\n');
  app.exit(1);
});
