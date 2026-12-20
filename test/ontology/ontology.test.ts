import { describe, it, expect, beforeEach } from 'vitest';
import { OntologyRegistry } from '../../src/ontology/registry.js';
import { InMemoryOntologyStorage, OntologyEngine } from '../../src/ontology/engine.js';
import { LineageGraph } from '../../src/ontology/lineage.js';
import { ActionRegistry } from '../../src/ontology/actions.js';
import { createDefaultOntologySystem } from '../../src/ontology/domain.js';

describe('Ontology Core & Registry', () => {
  let registry: OntologyRegistry;

  beforeEach(() => {
    registry = new OntologyRegistry();
  });

  it('should register and retrieve object types and validate properties', () => {
    registry.registerObjectType({
      name: 'User',
      primaryKey: 'email',
      properties: {
        email: { type: 'string', required: true },
        age: { type: 'integer', required: false },
      },
    });

    const userType = registry.getObjectType('User');
    expect(userType).toBeDefined();
    expect(userType?.primaryKey).toBe('email');

    const valid = registry.validateObject('User', { email: 'test@example.com', age: 30 });
    expect(valid.valid).toBe(true);

    const invalid = registry.validateObject('User', { age: 30 }); // missing primaryKey/required email
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.length).toBeGreaterThan(0);
  });

  it('should register link types and metrics', () => {
    registry.registerObjectType({
      name: 'A',
      primaryKey: 'id',
      properties: { id: { type: 'string', required: true } },
    });
    registry.registerObjectType({
      name: 'B',
      primaryKey: 'id',
      properties: { id: { type: 'string', required: true }, val: { type: 'number', required: true } },
    });

    registry.registerLinkType({
      name: 'link_a_b',
      sourceType: 'A',
      targetType: 'B',
      cardinality: 'one-to-many',
    });

    const link = registry.getLinkType('link_a_b');
    expect(link).toBeDefined();
    expect(link?.cardinality).toBe('one-to-many');

    registry.registerMetric({
      name: 'avg_val',
      objectType: 'B',
      computation: 'val',
      aggregation: 'avg',
    });

    const metric = registry.getMetric('avg_val');
    expect(metric).toBeDefined();
    expect(metric?.aggregation).toBe('avg');
  });
});

describe('Ontology Engine, Storage & Traversal', () => {
  it('should create objects, links, and perform traversal and aggregation', async () => {
    const system = createDefaultOntologySystem();
    const { engine } = system;

    const source = await engine.createObject('Source', { id: 'src-1', origin: 'web', reliability: 0.95 });
    const memory = await engine.createObject('Memory', { id: 'mem-1', content: 'Databricks ontology is powerful', freshnessScore: 0.9, pinned: true });

    const link = await engine.createLink('derived_from', 'mem-1', 'src-1');
    expect(link).toBeDefined();

    const retrieved = await engine.getObject('Memory', 'mem-1');
    expect(retrieved).toBeDefined();
    expect(retrieved?.properties.content).toBe('Databricks ontology is powerful');

    const neighbors = await engine.traverse('mem-1', 'derived_from', 1);
    expect(neighbors.length).toBe(1);
    expect(neighbors[0].id).toBe('src-1');

    const avgFreshness = await engine.aggregateMetric('memory_freshness');
    expect(avgFreshness).toBe(0.9);
  });
});

describe('Lineage and Impact Analysis', () => {
  it('should track lineage edges and perform impact analysis', () => {
    const lineage = new LineageGraph();
    lineage.addEdge('Source:src-1', 'Document:doc-1', 'Ingest');
    lineage.addEdge('Document:doc-1', 'Chunk:chunk-1', 'Chunking');
    lineage.addEdge('Chunk:chunk-1', 'Memory:mem-1', 'Embedding');

    const upstream = lineage.getUpstream('Chunk:chunk-1');
    expect(upstream.length).toBe(1);
    expect(upstream[0].source).toBe('Document:doc-1');

    const impact = lineage.impactAnalysis('Source:src-1');
    expect(impact).toContain('Document:doc-1');
    expect(impact).toContain('Chunk:chunk-1');
    expect(impact).toContain('Memory:mem-1');
  });
});

describe('Actions, Policies & Audit Logging', () => {
  it('should validate parameters, check RBAC policies, and maintain immutable audit log', () => {
    const actions = new ActionRegistry();
    actions.registerAction({
      name: 'pin_memory',
      boundObjectType: 'Memory',
      parameters: {
        memoryId: { type: 'string', required: true },
        pinned: { type: 'boolean', required: true },
      },
      requiredRoles: ['admin'],
    });

    const val = actions.validateParameters('pin_memory', { memoryId: 'm1', pinned: true });
    expect(val.valid).toBe(true);

    const unauthorized = actions.checkPolicy('pin_memory', ['user']);
    expect(unauthorized).toBe(false);

    const authorized = actions.checkPolicy('pin_memory', ['admin']);
    expect(authorized).toBe(true);

    const audit1 = actions.recordAudit('pin_memory', 'admin-user', { memoryId: 'm1', pinned: true }, { pinned: true });
    const audit2 = actions.recordAudit('pin_memory', 'admin-user', { memoryId: 'm2', pinned: false }, { pinned: false });

    expect(audit1.previousHash).toBe('GENESIS');
    expect(audit2.previousHash).toBe(audit1.hash);
    expect(actions.getAuditLog().length).toBe(2);
  });
});
