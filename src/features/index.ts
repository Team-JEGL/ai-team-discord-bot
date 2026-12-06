import { communicationModules } from './communication/index.js';
import { monitoringModules } from './monitoring/index.js';
import { operationsModules } from './operations/index.js';
import type { FeatureModule } from './types.js';

/**
 * Every feature module, in /help order. Each directory owns its modules, tables,
 * contracts and tests; this list is the only shared touch point.
 */
export const FEATURE_MODULES: readonly FeatureModule[] = [...communicationModules, ...monitoringModules, ...operationsModules];

/** Fails fast on two modules claiming the same command name or overlapping custom-id prefixes. */
export function assertDisjoint(modules: readonly FeatureModule[], reserved: { commands: string[]; prefixes: string[] }): void {
  const names = new Set(reserved.commands);
  const prefixes = [...reserved.prefixes];
  for (const m of modules) {
    for (const c of m.commands) {
      if (names.has(c.name)) throw new Error(`duplicate slash command /${c.name} (${m.name})`);
      names.add(c.name);
    }
    for (const p of m.componentPrefixes) {
      if (prefixes.some((q) => q.startsWith(p) || p.startsWith(q))) throw new Error(`overlapping custom-id prefix ${p} (${m.name})`);
      prefixes.push(p);
    }
  }
}
