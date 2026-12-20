import { z } from 'zod';

export const PropertyTypeSchema = z.enum(['string', 'number', 'boolean', 'integer', 'datetime', 'json']);
export type PropertyType = z.infer<typeof PropertyTypeSchema>;

export const PropertyDefinitionSchema = z.object({
  name: z.string().min(1),
  type: PropertyTypeSchema,
  description: z.string().optional(),
  required: z.boolean().default(false),
  unique: z.boolean().default(false),
});
export type PropertyDefinition = z.infer<typeof PropertyDefinitionSchema>;

export const ObjectTypeSchema = z.object({
  name: z.string().min(1),
  primaryKey: z.string().min(1),
  properties: z.record(PropertyDefinitionSchema),
  schemaVersion: z.number().int().positive().default(1),
  metadata: z.record(z.any()).optional(),
  tags: z.array(z.string()).optional(),
  deprecated: z.boolean().default(false),
});
export type ObjectType = z.infer<typeof ObjectTypeSchema>;

export const LinkTypeSchema = z.object({
  name: z.string().min(1),
  sourceType: z.string().min(1),
  targetType: z.string().min(1),
  cardinality: z.enum(['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many']),
  description: z.string().optional(),
  metadata: z.record(z.any()).optional(),
});
export type LinkType = z.infer<typeof LinkTypeSchema>;

export const MetricDefinitionSchema = z.object({
  name: z.string().min(1),
  objectType: z.string().min(1),
  computation: z.string().min(1), // Canonical computation description or formula
  aggregation: z.enum(['count', 'sum', 'avg', 'min', 'max', 'custom']),
  filters: z.record(z.any()).optional(),
  description: z.string().optional(),
});
export type MetricDefinition = z.infer<typeof MetricDefinitionSchema>;

export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectType>();
  private linkTypes = new Map<string, LinkType>();
  private metricDefinitions = new Map<string, MetricDefinition>();

  public registerObjectType(def: unknown): ObjectType {
    const parsed = ObjectTypeSchema.parse(def);
    if (!parsed.properties[parsed.primaryKey]) {
      throw new Error(`Primary key '${parsed.primaryKey}' must be defined in properties for object type '${parsed.name}'`);
    }
    this.objectTypes.set(parsed.name, parsed);
    return parsed;
  }

  public getObjectType(name: string): ObjectType | undefined {
    return this.objectTypes.get(name);
  }

  public listObjectTypes(): ObjectType[] {
    return Array.from(this.objectTypes.values());
  }

  public registerLinkType(def: unknown): LinkType {
    const parsed = LinkTypeSchema.parse(def);
    if (!this.objectTypes.has(parsed.sourceType)) {
      throw new Error(`Source object type '${parsed.sourceType}' does not exist`);
    }
    if (!this.objectTypes.has(parsed.targetType)) {
      throw new Error(`Target object type '${parsed.targetType}' does not exist`);
    }
    this.linkTypes.set(parsed.name, parsed);
    return parsed;
  }

  public getLinkType(name: string): LinkType | undefined {
    return this.linkTypes.get(name);
  }

  public listLinkTypes(): LinkType[] {
    return Array.from(this.linkTypes.values());
  }

  public registerMetric(def: unknown): MetricDefinition {
    const parsed = MetricDefinitionSchema.parse(def);
    if (!this.objectTypes.has(parsed.objectType)) {
      throw new Error(`Object type '${parsed.objectType}' for metric does not exist`);
    }
    this.metricDefinitions.set(parsed.name, parsed);
    return parsed;
  }

  public getMetric(name: string): MetricDefinition | undefined {
    return this.metricDefinitions.get(name);
  }

  public listMetrics(): MetricDefinition[] {
    return Array.from(this.metricDefinitions.values());
  }

  public validateObject(typeName: string, obj: Record<string, any>): { valid: boolean; errors: string[] } {
    const typeDef = this.getObjectType(typeName);
    if (!typeDef) {
      return { valid: false, errors: [`Object type '${typeName}' not found in registry`] };
    }
    const errors: string[] = [];
    for (const [propName, propDef] of Object.entries(typeDef.properties)) {
      const val = obj[propName];
      if (val === undefined || val === null) {
        if (propDef.required) {
          errors.push(`Missing required property '${propName}'`);
        }
        continue;
      }
      // Basic type checking
      switch (propDef.type) {
        case 'string':
        case 'datetime':
          if (typeof val !== 'string') errors.push(`Property '${propName}' must be a string`);
          break;
        case 'number':
          if (typeof val !== 'number') errors.push(`Property '${propName}' must be a number`);
          break;
        case 'integer':
          if (typeof val !== 'number' || !Number.isInteger(val)) errors.push(`Property '${propName}' must be an integer`);
          break;
        case 'boolean':
          if (typeof val !== 'boolean') errors.push(`Property '${propName}' must be a boolean`);
          break;
        case 'json':
          if (typeof val !== 'object') errors.push(`Property '${propName}' must be an object or array`);
          break;
      }
    }
    return { valid: errors.length === 0, errors };
  }
}
