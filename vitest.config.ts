import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { defineConfig } from 'vitest/config';

// Windows CI can supply TEMP via an 8.3 alias (for example RUNNER~1).
// Production deliberately rejects non-canonical workspace/recovery paths.
// Use an ordinary canonical scratch directory for tests instead of weakening
// those checks. Native realpath expands 8.3 names; realpathSync alone does not.
const tempEnvironment = process.platform === 'win32'
  ? { TEMP: realpathSync.native(tmpdir()), TMP: realpathSync.native(tmpdir()) }
  : {};

export default defineConfig({ test: { env: tempEnvironment } });
