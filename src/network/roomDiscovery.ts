import { type DiscoveryBeacon, GameConfig, type GamePhase } from '../game/gameModels.ts';
import { ProtocolCodec } from './protocol.ts';

/**
 * RoomBroadcaster ported from RoomDiscovery.kt (UDP 45455 -> HTTP/relay beacon in browser).
 * Broadcasts a v2|BEACON|... frame every 1.5s while the host room is active.
 */
export class RoomBroadcaster {
  private timer: number | null = null;
  private activeRoomId: string | null = null;
  private getBeaconState: (() => {
    roomId: string;
    hostName: string;
    port: number;
    playerCount: number;
    phase: GamePhase;
  }) | null = null;

  start(
    provider: () => {
      roomId: string;
      hostName: string;
      port: number;
      playerCount: number;
      phase: GamePhase;
    },
  ): void {
    this.stop();
    this.getBeaconState = provider;
    const initial = provider();
    this.activeRoomId = initial.roomId;

    void this.sendBeaconNow();
    this.timer = window.setInterval(() => {
      void this.sendBeaconNow();
    }, GameConfig.DISCOVERY_INTERVAL_MS);
  }

  async sendBeaconNow(): Promise<void> {
    if (!this.getBeaconState) return;
    const current = this.getBeaconState();
    const beacon: DiscoveryBeacon = {
      roomId: current.roomId,
      hostName: current.hostName,
      hostIp: '',
      port: current.port,
      playerCount: current.playerCount,
      maxPlayers: GameConfig.MAX_PLAYERS,
      phase: current.phase,
      timestampMs: Date.now(),
    };
    const frame = ProtocolCodec.encodeBeacon(beacon);
    try {
      await fetch('/api/rooms/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ frame }),
      });
    } catch {
      // Best-effort discovery beacon; next tick retries.
    }
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    const roomId = this.activeRoomId;
    this.activeRoomId = null;
    this.getBeaconState = null;
    if (roomId) {
      void fetch(`/api/rooms/beacon/${encodeURIComponent(roomId)}`, {
        method: 'DELETE',
        keepalive: true,
      }).catch(() => {
        // Ignore cleanup failure
      });
    }
  }
}

/**
 * RoomScanner ported from RoomDiscovery.kt.
 * Queries active v2|BEACON|... frames and decodes host IP/port/metadata automatically.
 */
export async function scanRooms(): Promise<DiscoveryBeacon[]> {
  const response = await fetch('/api/rooms');
  if (!response.ok) {
    throw new Error('Room scan failed.');
  }
  const data: { frames?: string[] } = await response.json();
  const frames = Array.isArray(data.frames) ? data.frames : [];
  const results: DiscoveryBeacon[] = [];
  for (const frame of frames) {
    const decoded = ProtocolCodec.decodeBeacon(frame);
    if (decoded) {
      results.push(decoded);
    }
  }
  results.sort((a, b) => b.timestampMs - a.timestampMs);
  return results;
}
