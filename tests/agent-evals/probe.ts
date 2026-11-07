import { app, safeStorage } from 'electron';
import path from 'node:path';
import { ModelConfigStore, ModelRegistry, ProfileSecrets } from '../../src/main/app/model-config';
import { DeepSeekProvider, ProviderError } from '../../src/main/providers/deepseek';
import { probeToolCalls } from '../../src/main/providers/capabilities';

/** No project text or tool execution: checks only whether the configured model emits a valid tool call. */
async function main(): Promise<void> {
  const directory = process.argv[2];
  if (!directory || !path.isAbsolute(directory)) throw new Error('Missing profile directory');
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
  const code = error instanceof ProviderError ? error.code : error instanceof Error ? error.message : 'unknown';
  process.stdout.write(JSON.stringify({ status: 'unavailable', errorCode: code }) + '\n');
  app.exit(1);
});
