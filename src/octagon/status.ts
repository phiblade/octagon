import { AgentStatus, AgentStatusPhase, AgentStatusTransport } from './hub';

export interface AgentStatusReporter {
  set(status: AgentStatus): void;
  close(): void;
}

const priority: Record<AgentStatusPhase, number> = {
  idle: 0,
  blocked: 1,
  error: 2,
  working: 3,
};

function sameStatus(a: AgentStatus | undefined, b: AgentStatus): boolean {
  return a?.phase === b.phase && a.detail === b.detail;
}

/** Combine conversation-local reports into one global status per agent. */
export class AgentStatusCoordinator {
  private readonly reports = new Map<string, Map<string, AgentStatus>>();
  private readonly published = new Map<string, AgentStatus>();

  constructor(private readonly transport: AgentStatusTransport) {}

  reporter(agentId: string, source: string): AgentStatusReporter {
    let sources = this.reports.get(agentId);
    if (!sources) {
      sources = new Map();
      this.reports.set(agentId, sources);
    }
    if (sources.has(source)) throw new Error('Duplicate agent status source');
    let closed = false;
    return {
      set: (status) => {
        if (closed) return;
        const previous = sources!.get(source);
        if (sameStatus(previous, status)) return;
        sources!.set(source, status);
        this.publish(agentId);
      },
      close: () => {
        if (closed) return;
        closed = true;
        sources!.delete(source);
        if (sources!.size) this.publish(agentId);
        else {
          this.reports.delete(agentId);
          this.published.delete(agentId);
        }
      },
    };
  }

  private publish(agentId: string): void {
    const statuses = [...(this.reports.get(agentId)?.values() ?? [])];
    const status = statuses.sort(
      (a, b) => priority[b.phase] - priority[a.phase] || b.since - a.since,
    )[0];
    if (!status || sameStatus(this.published.get(agentId), status)) return;
    this.published.set(agentId, status);
    try {
      this.transport.set(agentId, status);
    } catch {
      // Presence is advisory and must never interrupt durable message delivery.
    }
  }
}
