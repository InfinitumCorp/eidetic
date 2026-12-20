export interface LineageEdge {
  id: string;
  source: string; // object ID or field/column path
  target: string;
  transformation: string;
  timestamp: string;
}

export class LineageGraph {
  private edges = new Map<string, LineageEdge>();

  public addEdge(source: string, target: string, transformation: string): LineageEdge {
    const id = `${source}==[${transformation}]==>${target}`;
    const edge: LineageEdge = {
      id,
      source,
      target,
      transformation,
      timestamp: new Date().toISOString(),
    };
    this.edges.set(id, edge);
    return edge;
  }

  public getUpstream(targetId: string): LineageEdge[] {
    const results: LineageEdge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.target === targetId) {
        results.push(edge);
      }
    }
    return results;
  }

  public getDownstream(sourceId: string): LineageEdge[] {
    const results: LineageEdge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.source === sourceId) {
        results.push(edge);
      }
    }
    return results;
  }

  public impactAnalysis(nodeId: string): string[] {
    const impacted = new Set<string>();
    const queue = [nodeId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const down = this.getDownstream(current);
      for (const edge of down) {
        if (!impacted.has(edge.target)) {
          impacted.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
    return Array.from(impacted);
  }
}
