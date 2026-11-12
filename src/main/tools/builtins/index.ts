import { ToolRegistry } from '../registry';
import type { ToolAvailabilityContext, ToolRegistration } from '../types';
import { WorkspaceToolPack } from './workspace';
import { FileChangeToolPack } from './changes';
import { VerificationToolPack } from './verification';
import { FileOutputToolPack } from './output';

/** The single static entry point for application-owned built-in packs. */
export function createBuiltinToolCatalog(context: ToolAvailabilityContext, extraTools: readonly ToolRegistration[] = []) {
  const registry = new ToolRegistry();
  try {
    for (const pack of [WorkspaceToolPack, FileChangeToolPack, VerificationToolPack, FileOutputToolPack]) registry.registerPack(pack, context);
    for (const tool of extraTools) registry.register(tool);
    const catalog = registry.snapshot(context);
    return { catalog, async dispose() { catalog.dispose(); await registry.dispose(); } };
  } catch (error) {
    void registry.dispose().catch(() => {});
    throw error;
  }
}
