export interface HostedLocalSession {
  sessionId: string;
  encryptedManifest: string;
  sizeBytes: number;
  fileUri: string;
  createdAtEpochMs: number;
}

export class LocalSessionRegistry {
  private sessions = new Map<string, HostedLocalSession>();

  register(session: HostedLocalSession): void {
    this.sessions.set(session.sessionId, session);
  }

  get(sessionId: string): HostedLocalSession | undefined {
    return this.sessions.get(sessionId);
  }

  remove(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }
}

export function buildLocalDownloadUrl(
  hostIp: string,
  port: number,
  sessionId: string
): string {
  return `http://${hostIp.trim()}:${port}/v1/local/sessions/${encodeURIComponent(
    sessionId
  )}/blob`;
}
