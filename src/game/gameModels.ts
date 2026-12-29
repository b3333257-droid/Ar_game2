export const GameConfig = {
  MAX_PLAYERS: 4,
  INITIAL_HP: 100,
  TAG_DAMAGE: 25,
  MAX_PROCESSED_EVENTS: 256,
  DEFAULT_PORT: 45454,
  DISCOVERY_PORT: 45455,
  DISCOVERY_INTERVAL_MS: 1500,
  DISCOVERY_TTL_MS: 6000,
  DISCONNECT_GRACE_MS: 30_000,
  COUNTDOWN_DURATION_MS: 3000,
  RESPAWN_DELAY_MS: 5000,
} as const;

export enum GamePhase {
  LOBBY = 'LOBBY',
  COUNTDOWN = 'COUNTDOWN',
  ACTIVE = 'ACTIVE',
}

export interface PlayerState {
  id: string;
  name: string;
  hp: number;
  score: number;
  kills: number;
  deaths: number;
  alive: boolean;
  respawnRemainingMs: number;
  connected: boolean;
  isHost: boolean;
}

export function isPlayerEliminated(player: PlayerState): boolean {
  return !player.alive || player.hp <= 0;
}

export interface RoomState {
  version: number;
  phase: GamePhase;
  countdownRemainingMs: number;
  players: PlayerState[];
  lastEventSummary: string;
}

export interface DiscoveryBeacon {
  roomId: string;
  hostName: string;
  hostIp: string;
  port: number;
  playerCount: number;
  maxPlayers: number;
  phase: GamePhase;
  timestampMs: number;
}

export function createInitialRoomState(
  lastEventSummary = 'Room initialized.',
): RoomState {
  return {
    version: 0,
    phase: GamePhase.LOBBY,
    countdownRemainingMs: 0,
    players: [],
    lastEventSummary,
  };
}

export type ActionResult =
  | { kind: 'accepted'; state: RoomState; message: string }
  | { kind: 'rejected'; reason: string };
