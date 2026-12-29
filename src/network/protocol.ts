import {
  type DiscoveryBeacon,
  GamePhase,
  type PlayerState,
  type RoomState,
} from '../game/gameModels.ts';

/**
 * Protocol v2: bounded single-line pipe-delimited framing.
 * Uses standard UTF-8 URL encoding so Myanmar Unicode, delimiters,
 * and literal percent sequences round-trip losslessly.
 *
 * JOIN format:   v2|JOIN|playerId|name|reconnectToken
 * STATE format:  v2|STATE|version|phase|countdownRemainingMs|summary|players
 *   player entry: id,name,hp,score,kills,deaths,alive(1/0),respawnRemainingMs,connected(1/0),isHost(1/0)
 * BEACON format: v2|BEACON|roomId|hostName|hostIp|port|playerCount|maxPlayers|phase|timestampMs
 */
export const Protocol = {
  VERSION: 'v2',
  MAX_LINE_LENGTH: 4096,
} as const;

export type NetMessage =
  | { type: 'JOIN'; playerId: string; name: string; reconnectToken: string }
  | {
      type: 'SHOOT';
      playerId: string;
      eventId: string;
      targetId: string | null;
    }
  | { type: 'LEAVE'; playerId: string }
  | { type: 'PING'; timestampMs: number }
  | { type: 'PONG'; timestampMs: number }
  | { type: 'ERROR'; reason: string }
  | { type: 'STATE'; roomState: RoomState };

function enc(value: string): string {
  return encodeURIComponent(value);
}

function dec(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, '%20'));
}

function parseIntStrict(raw: string): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : null;
}

function parseGamePhase(raw: string): GamePhase | null {
  if (
    raw === GamePhase.LOBBY ||
    raw === GamePhase.COUNTDOWN ||
    raw === GamePhase.ACTIVE
  ) {
    return raw;
  }
  return null;
}

export const ProtocolCodec = {
  encode(msg: NetMessage): string {
    switch (msg.type) {
      case 'JOIN':
        return [
          Protocol.VERSION,
          'JOIN',
          enc(msg.playerId),
          enc(msg.name),
          enc(msg.reconnectToken),
        ].join('|');
      case 'SHOOT':
        return [
          Protocol.VERSION,
          'SHOOT',
          enc(msg.playerId),
          enc(msg.eventId),
          enc(msg.targetId ?? ''),
        ].join('|');
      case 'LEAVE':
        return [Protocol.VERSION, 'LEAVE', enc(msg.playerId)].join('|');
      case 'PING':
        return [Protocol.VERSION, 'PING', String(Math.trunc(msg.timestampMs))].join(
          '|',
        );
      case 'PONG':
        return [Protocol.VERSION, 'PONG', String(Math.trunc(msg.timestampMs))].join(
          '|',
        );
      case 'ERROR':
        return [Protocol.VERSION, 'ERROR', enc(msg.reason)].join('|');
      case 'STATE': {
        const playersEncoded = msg.roomState.players
          .map((p) =>
            [
              enc(p.id),
              enc(p.name),
              String(Math.trunc(p.hp)),
              String(Math.trunc(p.score)),
              String(Math.trunc(p.kills)),
              String(Math.trunc(p.deaths)),
              p.alive ? '1' : '0',
              String(Math.max(0, Math.trunc(p.respawnRemainingMs))),
              p.connected ? '1' : '0',
              p.isHost ? '1' : '0',
            ].join(','),
          )
          .join(';');
        return [
          Protocol.VERSION,
          'STATE',
          String(Math.trunc(msg.roomState.version)),
          msg.roomState.phase,
          String(Math.max(0, Math.trunc(msg.roomState.countdownRemainingMs))),
          enc(msg.roomState.lastEventSummary),
          playersEncoded,
        ].join('|');
      }
    }
  },

  decode(line: string): NetMessage | null {
    if (!line.trim() || line.length > Protocol.MAX_LINE_LENGTH) return null;
    const parts = line.split('|');
    if (parts.length < 2 || parts[0] !== Protocol.VERSION) return null;

    try {
      switch (parts[1]) {
        case 'JOIN': {
          if (parts.length !== 5) return null;
          const playerId = dec(parts[2]);
          const name = dec(parts[3]);
          const reconnectToken = dec(parts[4]);
          if (!playerId.trim() || !reconnectToken.trim()) return null;
          return { type: 'JOIN', playerId, name, reconnectToken };
        }
        case 'SHOOT': {
          if (parts.length !== 5) return null;
          const playerId = dec(parts[2]);
          const eventId = dec(parts[3]);
          const decodedTarget = dec(parts[4]);
          const targetId = decodedTarget.trim().length > 0 ? decodedTarget : null;
          if (!playerId.trim() || !eventId.trim()) return null;
          return { type: 'SHOOT', playerId, eventId, targetId };
        }
        case 'LEAVE': {
          if (parts.length !== 3) return null;
          const playerId = dec(parts[2]);
          if (!playerId.trim()) return null;
          return { type: 'LEAVE', playerId };
        }
        case 'PING': {
          if (parts.length < 3) return null;
          const ts = parseIntStrict(parts[2]);
          if (ts === null) return null;
          return { type: 'PING', timestampMs: ts };
        }
        case 'PONG': {
          if (parts.length < 3) return null;
          const ts = parseIntStrict(parts[2]);
          if (ts === null) return null;
          return { type: 'PONG', timestampMs: ts };
        }
        case 'ERROR': {
          if (parts.length !== 3) return null;
          return { type: 'ERROR', reason: dec(parts[2]) };
        }
        case 'STATE': {
          if (parts.length !== 7) return null;
          const version = parseIntStrict(parts[2]);
          if (version === null || version < 0) return null;
          const phase = parseGamePhase(parts[3]);
          if (phase === null) return null;
          const countdownRemainingMs = parseIntStrict(parts[4]);
          if (countdownRemainingMs === null || countdownRemainingMs < 0) {
            return null;
          }
          const lastEventSummary = dec(parts[5]);
          const rawPlayers = parts[6];
          const players: PlayerState[] = [];
          if (rawPlayers.trim().length > 0) {
            for (const entry of rawPlayers.split(';')) {
              const fields = entry.split(',');
              if (fields.length !== 10) continue;
              const hp = parseIntStrict(fields[2]);
              const score = parseIntStrict(fields[3]);
              const kills = parseIntStrict(fields[4]);
              const deaths = parseIntStrict(fields[5]);
              const respawnRemainingMs = parseIntStrict(fields[7]);
              if (
                hp === null ||
                score === null ||
                kills === null ||
                deaths === null ||
                respawnRemainingMs === null ||
                respawnRemainingMs < 0
              ) {
                continue;
              }
              players.push({
                id: dec(fields[0]),
                name: dec(fields[1]),
                hp,
                score,
                kills,
                deaths,
                alive: fields[6] === '1',
                respawnRemainingMs,
                connected: fields[8] === '1',
                isHost: fields[9] === '1',
              });
            }
          }
          return {
            type: 'STATE',
            roomState: {
              version,
              phase,
              countdownRemainingMs,
              players,
              lastEventSummary,
            },
          };
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  },

  encodeBeacon(beacon: DiscoveryBeacon): string {
    return [
      Protocol.VERSION,
      'BEACON',
      enc(beacon.roomId),
      enc(beacon.hostName),
      enc(beacon.hostIp),
      String(Math.trunc(beacon.port)),
      String(Math.trunc(beacon.playerCount)),
      String(Math.trunc(beacon.maxPlayers)),
      beacon.phase,
      String(Math.trunc(beacon.timestampMs)),
    ].join('|');
  },

  decodeBeacon(line: string): DiscoveryBeacon | null {
    if (!line.trim() || line.length > Protocol.MAX_LINE_LENGTH) return null;
    const parts = line.split('|');
    if (parts.length !== 10 || parts[0] !== Protocol.VERSION || parts[1] !== 'BEACON') {
      return null;
    }
    try {
      const roomId = dec(parts[2]);
      const hostName = dec(parts[3]);
      const hostIp = dec(parts[4]);
      const port = parseIntStrict(parts[5]);
      const playerCount = parseIntStrict(parts[6]);
      const maxPlayers = parseIntStrict(parts[7]);
      const phase = parseGamePhase(parts[8]);
      const timestampMs = parseIntStrict(parts[9]);
      if (
        !roomId.trim() ||
        !hostName.trim() ||
        port === null ||
        port < 1024 ||
        port > 65535 ||
        playerCount === null ||
        playerCount < 0 ||
        maxPlayers === null ||
        maxPlayers <= 0 ||
        phase === null ||
        timestampMs === null ||
        timestampMs < 0
      ) {
        return null;
      }
      return {
        roomId,
        hostName,
        hostIp,
        port,
        playerCount,
        maxPlayers,
        phase,
        timestampMs,
      };
    } catch {
      return null;
    }
  },
};
