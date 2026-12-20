import { OntologyRegistry } from './registry.js';
import { InMemoryOntologyStorage, OntologyEngine } from './engine.js';
import { LineageGraph } from './lineage.js';
import { ActionRegistry } from './actions.js';

export function createDefaultOntologySystem() {
  const registry = new OntologyRegistry();
  const storage = new InMemoryOntologyStorage();
  const engine = new OntologyEngine(registry, storage);
  const lineage = new LineageGraph();
  const actions = new ActionRegistry();

  // 5. Seed the ontology with this product's real domain
  // Object Types: Memory, Document, Chunk, Entity, Source, Tag
  registry.registerObjectType({
    name: 'Memory',
    primaryKey: 'id',
    properties: {
      id: { type: 'string', required: true },
      content: { type: 'string', required: true },
      freshnessScore: { type: 'number', required: true },
      pinned: { type: 'boolean', required: false },
    },
  });

  registry.registerObjectType({
    name: 'Document',
    primaryKey: 'id',
    properties: {
      id: { type: 'string', required: true },
      title: { type: 'string', required: true },
      uri: { type: 'string', required: true },
    },
  });

  registry.registerObjectType({
    name: 'Chunk',
    primaryKey: 'id',
    properties: {
      id: { type: 'string', required: true },
      text: { type: 'string', required: true },
      index: { type: 'integer', required: true },
    },
  });

  registry.registerObjectType({
    name: 'Entity',
    primaryKey: 'id',
    properties: {
      id: { type: 'string', required: true },
      name: { type: 'string', required: true },
      category: { type: 'string', required: true },
    },
  });

  registry.registerObjectType({
    name: 'Source',
    primaryKey: 'id',
    properties: {
      id: { type: 'string', required: true },
      origin: { type: 'string', required: true },
      reliability: { type: 'number', required: true },
    },
  });

  registry.registerObjectType({
    name: 'Tag',
    primaryKey: 'id',
    properties: {
      id: { type: 'string', required: true },
      label: { type: 'string', required: true },
    },
  });

  // Links: Memory-derived_from-Source, Document-has-Chunk, Chunk-mentions-Entity, Memory-tagged-Tag
  registry.registerLinkType({
    name: 'derived_from',
    sourceType: 'Memory',
    targetType: 'Source',
    cardinality: 'many-to-one',
  });

  registry.registerLinkType({
    name: 'has_chunk',
    sourceType: 'Document',
    targetType: 'Chunk',
    cardinality: 'one-to-many',
  });

  registry.registerLinkType({
    name: 'mentions',
    sourceType: 'Chunk',
    targetType: 'Entity',
    cardinality: 'many-to-many',
  });

  registry.registerLinkType({
    name: 'tagged',
    sourceType: 'Memory',
    targetType: 'Tag',
    cardinality: 'many-to-many',
  });

  // Metrics: recall hit rate, memory freshness
  registry.registerMetric({
    name: 'recall_hit_rate',
    objectType: 'Memory',
    computation: 'pinned',
    aggregation: 'avg',
  });

  registry.registerMetric({
    name: 'memory_freshness',
    objectType: 'Memory',
    computation: 'freshnessScore',
    aggregation: 'avg',
  });

  // Actions: pin_memory, forget_memory, merge_entities
  actions.registerAction({
    name: 'pin_memory',
    boundObjectType: 'Memory',
    parameters: {
      memoryId: { type: 'string', required: true },
      pinned: { type: 'boolean', required: true },
    },
    requiredRoles: ['editor', 'admin'],
  });

  actions.registerAction({
    name: 'forget_memory',
    boundObjectType: 'Memory',
    parameters: {
      memoryId: { type: 'string', required: true },
    },
    requiredRoles: ['admin'],
  });

  actions.registerAction({
    name: 'merge_entities',
    boundObjectType: 'Entity',
    parameters: {
      sourceEntityId: { type: 'string', required: true },
      targetEntityId: { type: 'string', required: true },
    },
    requiredRoles: ['admin'],
  });

  return { registry, storage, engine, lineage, actions };
}
