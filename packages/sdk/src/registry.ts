import type { ActionDef, Effect } from './action.js';
import { ZtrError } from './errors.js';
import { toJsonSchema, type JsonSchema } from './json-schema.js';

export interface ActionDescription {
  id: string;
  version: number;
  title: string;
  description: string;
  effects: Effect[];
  permissions: string[];
  idempotent: boolean;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  toolId?: string;
}

export class ActionRegistry {
  private readonly actions = new Map<string, ActionDef<any, any>>();

  register(def: ActionDef<any, any>): void {
    if (this.actions.has(def.id)) {
      throw new ZtrError('conflict', `action "${def.id}" is already registered`);
    }
    this.actions.set(def.id, def);
  }

  unregisterTool(toolId: string): void {
    for (const [id, def] of this.actions) {
      if (def.toolId === toolId) this.actions.delete(id);
    }
  }

  get(id: string): ActionDef<any, any> | undefined {
    return this.actions.get(id);
  }

  list(filter?: { toolId?: string }): ActionDef<any, any>[] {
    const all = [...this.actions.values()];
    if (filter?.toolId === undefined) return all;
    return all.filter((a) => a.toolId === filter.toolId);
  }

  describe(id: string): ActionDescription {
    const def = this.get(id);
    if (!def) throw new ZtrError('not_found', `action "${id}" not found`);
    const d: ActionDescription = {
      id: def.id,
      version: def.version,
      title: def.title,
      description: def.description,
      effects: def.effects,
      permissions: def.permissions,
      idempotent: def.idempotent,
      inputSchema: toJsonSchema(def.input, 'input'),
      outputSchema: toJsonSchema(def.output, 'output'),
    };
    if (def.toolId !== undefined) d.toolId = def.toolId;
    return d;
  }
}
