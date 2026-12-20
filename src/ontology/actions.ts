import { z } from 'zod';

export const ActionParameterSchema = z.object({
  name: z.string().min(1),
  type: z.enum(['string', 'number', 'boolean', 'json']),
  required: z.boolean().default(true),
  description: z.string().optional(),
});
export type ActionParameter = z.infer<typeof ActionParameterSchema>;

export const ActionDefinitionSchema = z.object({
  name: z.string().min(1),
  boundObjectType: z.string().min(1),
  parameters: z.record(ActionParameterSchema),
  description: z.string().optional(),
  requiredRoles: z.array(z.string()).default([]),
});
export type ActionDefinition = z.infer<typeof ActionDefinitionSchema>;

export interface AuditLogEntry {
  id: string;
  actionName: string;
  actor: string;
  parameters: Record<string, any>;
  changes: Record<string, any>;
  timestamp: string;
  previousHash?: string;
  hash: string;
}

export class ActionRegistry {
  private actions = new Map<string, ActionDefinition>();
  private auditLog: AuditLogEntry[] = [];

  public registerAction(def: unknown): ActionDefinition {
    const parsed = ActionDefinitionSchema.parse(def);
    this.actions.set(parsed.name, parsed);
    return parsed;
  }

  public getAction(name: string): ActionDefinition | undefined {
    return this.actions.get(name);
  }

  public listActions(): ActionDefinition[] {
    return Array.from(this.actions.values());
  }

  public validateParameters(actionName: string, params: Record<string, any>): { valid: boolean; errors: string[] } {
    const action = this.getAction(actionName);
    if (!action) return { valid: false, errors: [`Action '${actionName}' not found`] };

    const errors: string[] = [];
    for (const [paramName, paramDef] of Object.entries(action.parameters)) {
      const val = params[paramName];
      if (val === undefined || val === null) {
        if (paramDef.required) {
          errors.push(`Missing required parameter '${paramName}'`);
        }
        continue;
      }
      switch (paramDef.type) {
        case 'string':
          if (typeof val !== 'string') errors.push(`Parameter '${paramName}' must be a string`);
          break;
        case 'number':
          if (typeof val !== 'number') errors.push(`Parameter '${paramName}' must be a number`);
          break;
        case 'boolean':
          if (typeof val !== 'boolean') errors.push(`Parameter '${paramName}' must be a boolean`);
          break;
        case 'json':
          if (typeof val !== 'object') errors.push(`Parameter '${paramName}' must be an object or array`);
          break;
      }
    }
    return { valid: errors.length === 0, errors };
  }

  public checkPolicy(actionName: string, userRoles: string[]): boolean {
    const action = this.getAction(actionName);
    if (!action) return false;
    if (action.requiredRoles.length === 0) return true;
    return action.requiredRoles.some(role => userRoles.includes(role));
  }

  public recordAudit(actionName: string, actor: string, parameters: Record<string, any>, changes: Record<string, any>): AuditLogEntry {
    const timestamp = new Date().toISOString();
    const previousHash = this.auditLog.length > 0 ? this.auditLog[this.auditLog.length - 1].hash : 'GENESIS';
    const raw = JSON.stringify({ actionName, actor, parameters, changes, timestamp, previousHash });
    // simple deterministic pseudo-hash for test/audit immutability demonstration
    let hash = 0;
    for (let i = 0; i < raw.length; i++) {
      hash = (hash << 5) - hash + raw.charCodeAt(i);
      hash |= 0;
    }
    const entry: AuditLogEntry = {
      id: `audit-${this.auditLog.length + 1}`,
      actionName,
      actor,
      parameters,
      changes,
      timestamp,
      previousHash,
      hash: Math.abs(hash).toString(16),
    };
    this.auditLog.push(entry);
    return entry;
  }

  public getAuditLog(): AuditLogEntry[] {
    return [...this.auditLog];
  }
}
