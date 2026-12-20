import { OntologyRegistry } from './registry';

export function createDefaultOntologySystem() {
  const registry = new OntologyRegistry();

  // Seed Domain (ObjectType Registry)
  registry.registerObjectType({
    name: 'Memory',
    primaryKey: 'id',
    properties: {
      id: { name: 'id', type: 'string', required: true, unique: true },
      content: { name: 'content', type: 'string', required: true },
      timestamp: { name: 'timestamp', type: 'datetime' }
    }
  });

  registry.registerObjectType({
    name: 'Document',
    primaryKey: 'id',
    properties: {
      id: { name: 'id', type: 'string', required: true, unique: true },
      title: { name: 'title', type: 'string', required: true }
    }
  });

  registry.registerObjectType({
    name: 'Chunk',
    primaryKey: 'id',
    properties: {
      id: { name: 'id', type: 'string', required: true, unique: true },
      docId: { name: 'docId', type: 'string', required: true },
      text: { name: 'text', type: 'string' }
    }
  });

  registry.registerObjectType({
    name: 'Entity',
    primaryKey: 'id',
    properties: {
      id: { name: 'id', type: 'string', required: true, unique: true },
      name: { name: 'name', type: 'string', required: true }
    }
  });

  registry.registerObjectType({
    name: 'Source',
    primaryKey: 'id',
    properties: {
      id: { name: 'id', type: 'string', required: true, unique: true },
      url: { name: 'url', type: 'string' }
    }
  });

  registry.registerObjectType({
    name: 'Tag',
    primaryKey: 'id',
    properties: {
      id: { name: 'id', type: 'string', required: true, unique: true },
      label: { name: 'label', type: 'string', required: true }
    }
  });

  // Seed Links
  registry.registerLinkType({
    name: 'derived_from',
    sourceType: 'Memory',
    targetType: 'Source',
    cardinality: 'many-to-one'
  });

  registry.registerLinkType({
    name: 'has_chunk',
    sourceType: 'Document',
    targetType: 'Chunk',
    cardinality: 'one-to-many'
  });

  registry.registerLinkType({
    name: 'mentions',
    sourceType: 'Chunk',
    targetType: 'Entity',
    cardinality: 'many-to-many'
  });

  registry.registerLinkType({
    name: 'tagged',
    sourceType: 'Memory',
    targetType: 'Tag',
    cardinality: 'many-to-many'
  });

  // Seed Metrics
  registry.registerMetric({
    name: 'recall_hit_rate',
    objectType: 'Memory',
    computation: 'hits / total_queries',
    aggregation: 'avg',
    description: 'Average hit rate for memory recall'
  });

  registry.registerMetric({
    name: 'memory_freshness',
    objectType: 'Memory',
    computation: 'current_date - last_accessed',
    aggregation: 'avg',
    description: 'Average age of memory since last access'
  });

  // Mock engine and system for testing
  // Real implementation will be provided in subsequent steps
  const engine = {
    createObject: async (type: string, props: any) => ({ id: props.id, type, properties: props }),
    getObject: async (type: string, id: string) => ({ id, type, properties: {} }),
    createLink: async (name: string, source: string, target: string) => ({ name, source, target }),
    traverse: async (id: string, link: string, depth: number) => [],
    aggregateMetric: async (metricName: string) => 0.9
  };

  return { registry, engine };
}
