import { z } from 'zod';
import { OntologyRegistry } from './registry.js';

export interface ObjectInstance {
  id: string;
  type: string;
  properties: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

export interface LinkInstance {
  id: string;
  linkTypeName: string;
  sourceId: string;
  targetId: string;
  properties?: Record<string, any>;
}

export interface OntologyStorageAdapter {
  saveObject(instance: ObjectInstance): Promise<void>;
  getObject(type: string, id: string): Promise<ObjectInstance | undefined>;
  listObjects(type: string, filter?: Record<string, any>): Promise<ObjectInstance[]>;
  deleteObject(type: string, id: string): Promise<boolean>;

  saveLink(link: LinkInstance): Promise<void>;
  getLinksForObject(objectId: string, linkTypeName?: string): Promise<LinkInstance[]>;
  deleteLink(id: string): Promise<boolean>;
}

export class InMemoryOntologyStorage implements OntologyStorageAdapter {
  private objects = new Map<string, ObjectInstance>(); // key: type:id
  private links = new Map<string, LinkInstance>();     // key: id

  async saveObject(instance: ObjectInstance): Promise<void> {
    this.objects.set(`${instance.type}:${instance.id}`, { ...instance });
  }

  async getObject(type: string, id: string): Promise<ObjectInstance | undefined> {
    const item = this.objects.get(`${type}:${id}`);
    return item ? { ...item } : undefined;
  }

  async listObjects(type: string, filter?: Record<string, any>): Promise<ObjectInstance[]> {
    const results: ObjectInstance[] = [];
    for (const obj of this.objects.values()) {
      if (obj.type !== type) continue;
      let matches = true;
      if (filter) {
        for (const [k, v] of Object.entries(filter)) {
          if (obj.properties[k] !== v) {
            matches = false;
            break;
          }
        }
      }
      if (matches) {
        results.push({ ...obj });
      }
    }
    return results;
  }

  async deleteObject(type: string, id: string): Promise<boolean> {
    return this.objects.delete(`${type}:${id}`);
  }

  async saveLink(link: LinkInstance): Promise<void> {
    this.links.set(link.id, { ...link });
  }

  async getLinksForObject(objectId: string, linkTypeName?: string): Promise<LinkInstance[]> {
    const results: LinkInstance[] = [];
    for (const link of this.links.values()) {
      if (link.sourceId === objectId || link.targetId === objectId) {
        if (!linkTypeName || link.linkTypeName === linkTypeName) {
          results.push({ ...link });
        }
      }
    }
    return results;
  }

  async deleteLink(id: string): Promise<boolean> {
    return this.links.delete(id);
  }
}

export class OntologyEngine {
  constructor(public registry: OntologyRegistry, public storage: OntologyStorageAdapter) {}

  async createObject(type: string, properties: Record<string, any>): Promise<ObjectInstance> {
    const typeDef = this.registry.getObjectType(type);
    if (!typeDef) throw new Error(`Object type '${type}' not registered`);

    const validation = this.registry.validateObject(type, properties);
    if (!validation.valid) {
      throw new Error(`Validation failed for object type '${type}': ${validation.errors.join(', ')}`);
    }

    const primaryKeyProp = typeDef.primaryKey;
    const id = properties[primaryKeyProp];
    if (id === undefined || id === null) {
      throw new Error(`Primary key value missing for property '${primaryKeyProp}'`);
    }

    const now = new Date().toISOString();
    const instance: ObjectInstance = {
      id: String(id),
      type,
      properties: { ...properties },
      createdAt: now,
      updatedAt: now,
    };

    await this.storage.saveObject(instance);
    return instance;
  }

  async getObject(type: string, id: string): Promise<ObjectInstance | undefined> {
    return this.storage.getObject(type, id);
  }

  async createLink(linkTypeName: string, sourceId: string, targetId: string, properties?: Record<string, any>): Promise<LinkInstance> {
    const linkType = this.registry.getLinkType(linkTypeName);
    if (!linkType) throw new Error(`Link type '${linkTypeName}' not registered`);

    // Verify source and target exist
    // We check storage across registered types or directly
    const sourceObj = await this.findAnyObject(sourceId);
    if (!sourceObj) throw new Error(`Source object with ID '${sourceId}' not found`);
    if (sourceObj.type !== linkType.sourceType) {
      throw new Error(`Source object type '${sourceObj.type}' does not match link source type '${linkType.sourceType}'`);
    }

    const targetObj = await this.findAnyObject(targetId);
    if (!targetObj) throw new Error(`Target object with ID '${targetId}' not found`);
    if (targetObj.type !== linkType.targetType) {
      throw new Error(`Target object type '${targetObj.type}' does not match link target type '${linkType.targetType}'`);
    }

    const id = `${linkTypeName}:${sourceId}->${targetId}`;
    const link: LinkInstance = {
      id,
      linkTypeName,
      sourceId,
      targetId,
      properties,
    };

    await this.storage.saveLink(link);
    return link;
  }

  private async findAnyObject(id: string): Promise<ObjectInstance | undefined> {
    for (const objType of this.registry.listObjectTypes()) {
      const obj = await this.storage.getObject(objType.name, id);
      if (obj) return obj;
    }
    return undefined;
  }

  async traverse(startId: string, linkTypeName: string, maxDepth = 1, currentDepth = 1, visited = new Set<string>()): Promise<ObjectInstance[]> {
    if (currentDepth > maxDepth || visited.has(startId)) return [];
    visited.add(startId);

    const links = await this.storage.getLinksForObject(startId, linkTypeName);
    const neighbors: ObjectInstance[] = [];

    for (const link of links) {
      const neighborId = link.sourceId === startId ? link.targetId : link.sourceId;
      if (visited.has(neighborId)) continue;
      const neighborObj = await this.findAnyObject(neighborId);
      if (neighborObj) {
        neighbors.push(neighborObj);
        if (currentDepth < maxDepth) {
          const subNeighbors = await this.traverse(neighborId, linkTypeName, maxDepth, currentDepth + 1, visited);
          neighbors.push(...subNeighbors);
        }
      }
    }
    return neighbors;
  }

  async aggregateMetric(metricName: string): Promise<number> {
    const metric = this.registry.getMetric(metricName);
    if (!metric) throw new Error(`Metric '${metricName}' not registered`);

    const objects = await this.storage.listObjects(metric.objectType, metric.filters);
    if (objects.length === 0) return 0;

    switch (metric.aggregation) {
      case 'count':
        return objects.length;
      case 'sum': {
        let sum = 0;
        for (const obj of objects) {
          const val = Number(obj.properties[metric.computation] || 0);
          sum += isNaN(val) ? 0 : val;
        }
        return sum;
      }
      case 'avg': {
        let sum = 0;
        let count = 0;
        for (const obj of objects) {
          const val = Number(obj.properties[metric.computation] || 0);
          if (!isNaN(val)) {
            sum += val;
            count++;
          }
        }
        return count === 0 ? 0 : sum / count;
      }
      default:
        return objects.length;
    }
  }
}
