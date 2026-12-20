# Databricks-style Ontology in Eidetic

Eidetic includes a production-grade, Databricks Unity-style Ontology layer that structures business objects, relationships, governance metrics, data lineage, governed actions, and agent bindings.

## Architecture

1. **Semantic Object & Relationship Registry (`src/ontology/registry.ts`)**:
   - Typed Object Types with primary keys, typed property schemas (`string`, `number`, `integer`, `boolean`, `datetime`, `json`), versioning, and metadata/tags.
   - Link Types defining directed or symmetric relationships with strict cardinality constraints (`one-to-one`, `one-to-many`, `many-to-one`, `many-to-many`).
   - Governed Metric Definitions with canonical computations and aggregations (`count`, `sum`, `avg`).

2. **Storage, Traversal & Engine (`src/ontology/engine.ts`)**:
   - Persistence adapters and in-memory engine supporting strict validation on object creation and updates.
   - Multi-hop graph traversal and semantic metric aggregations.

3. **Lineage & Provenance Graph (`src/ontology/lineage.ts`)**:
   - Object and field-level lineage edges tracking upstream sources and transformations.
   - Automated impact analysis returning downstream dependents.

4. **Governed Action Types & Agent Bindings (`src/ontology/actions.ts`)**:
   - Declarative action definitions bound to object types.
   - RBAC/ABAC role checks, parameter validation, and hash-chained append-only audit logging.

5. **Domain Seed (`src/ontology/domain.ts`)**:
   - Seeds the ontology with the product domain:
     - **Objects**: `Memory`, `Document`, `Chunk`, `Entity`, `Source`, `Tag`.
     - **Links**: `derived_from`, `has_chunk`, `mentions`, `tagged`.
     - **Metrics**: `recall_hit_rate`, `memory_freshness`.
     - **Actions**: `pin_memory`, `forget_memory`, `merge_entities`.
