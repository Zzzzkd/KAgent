import { ToolRegistry } from '../registry';
import type { ToolAvailabilityContext } from '../types';
import { WorkspaceToolPack } from './workspace';
import { FileChangeToolPack } from './changes';
import { VerificationToolPack } from './verification';

/** The single static entry point for application-owned built-in packs. */
export function createBuiltinToolCatalog(context: ToolAvailabilityContext) {
  const registry = new ToolRegistry();
  try {
    for (const pack of [WorkspaceToolPack, FileChangeToolPack, VerificationToolPack]) registry.registerPack(pack, context);
    const catalog = registry.snapshot(context);
    return { catalog, async dispose() { catalog.dispose(); await registry.dispose(); } };
  } catch (error) {
    void registry.dispose().catch(() => {});
    throw error;
  }
}
