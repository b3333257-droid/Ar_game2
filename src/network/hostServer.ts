import { GameEngine } from '../game/gameEngine.ts';
import { type RoomState } from '../game/gameModels.ts';
import { ProtocolCodec } from './protocol.ts';
import { RoomBroadcaster } from './roomDiscovery.ts';

interface RelayEvent {
  event: 'host_ready' | 'client_connected' | 'client_message' | 'client_disconnected';
  port?: number;
  connId?: string;
  payload?: string;
}

/**
 * Authoritative HostServer (v0.2.0).
 * Preserves v0.1.4 generation guard, bounded relay checks, and host-first join.
 * Adds 1s gameEngine.tick() loop (countdown + 5s respawn + offline eviction)
 * and RoomBroadcaster beacon updates every 1.5s.
 */
export class HostServer {
  private readonly gameEngine: GameEngine;
  private readonly onStateUpdated: (state: RoomState) => void;
  private readonly onLog: (msg: string) => void;
  private readonly broadcaster = new RoomBroadcaster();

  private ws: WebSocket | null = null;
  private running = false;
  private serverGen = 0;
  private tickTimer: number | null = null;
  private connToPlayerId = new Map<string, string>();
  private playerIdToConn = new Map<string, string>();

  constructor(
    gameEngine: GameEngine,
    onStateUpdated: (state: RoomState) => void,
    onLog: (msg: string) => void,
  ) {
    this.gameEngine = gameEngine;
    this.onStateUpdated = onStateUpdated;
    this.onLog = onLog;
  }

  start(options: {
    port: number;
    hostPlayerId: string;
    hostPlayerName: string;
    onStarted: (initialState: RoomState) => void;
    onStartFailed: (reason: string) => void;
  }): void {
    this.stop();
    const myGen = ++this.serverGen;
    this.running = true;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws?role=host&port=${encodeURIComponent(String(options.port))}&hostId=${encodeURIComponent(options.hostPlayerId)}`;

    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
    } catch (err) {
      this.running = false;
      const reason = err instanceof Error ? err.message : 'Unable to open socket';
      this.onLog(`Host failed: ${reason}`);
      options.onStartFailed(reason);
      return;
    }

    this.ws = socket;
    let startedCalled = false;

    socket.onmessage = (event) => {
      if (this.serverGen !== myGen || !this.running) return;
      let frame: RelayEvent;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (frame.event === 'host_ready' && !startedCalled) {
        startedCalled = true;
        this.gameEngine.clearRoom();
        const joinRes = this.gameEngine.joinPlayer(
          options.hostPlayerId,
          options.hostPlayerName,
          { isHost: true },
        );
        if (joinRes.kind === 'rejected') {
          this.stop();
          this.onLog(`Host join rejected: ${joinRes.reason}`);
          options.onStartFailed(joinRes.reason);
          return;
        }

        const initialState = joinRes.state;
        this.onLog(`Host listening on port ${options.port} (v2)`);
        this.onStateUpdated(initialState);
        options.onStarted(initialState);

        this.broadcaster.start(() => {
          const snap = this.gameEngine.snapshot();
          return {
            roomId: options.hostPlayerId,
            hostName:
              snap.players.find((p) => p.isHost)?.name || options.hostPlayerName,
            port: options.port,
            playerCount: snap.players.filter((p) => p.connected).length,
            phase: snap.phase,
          };
        });

        this.tickTimer = window.setInterval(() => {
          if (this.serverGen !== myGen || !this.running) return;
          const ticked = this.gameEngine.tick();
          if (ticked) {
            this.onLog(ticked.lastEventSummary);
            this.broadcastState(ticked);
          }
        }, 1000);
        return;
      }

      if (frame.event === 'client_connected' && frame.connId) {
        this.onLog(`Client socket connected (${frame.connId})`);
        return;
      }

      if (
        frame.event === 'client_message' &&
        frame.connId &&
        typeof frame.payload === 'string'
      ) {
        this.handleClientMessage(frame.connId, frame.payload);
        return;
      }

      if (frame.event === 'client_disconnected' && frame.connId) {
        this.handleClientDisconnected(frame.connId);
      }
    };

    socket.onclose = (event) => {
      if (this.serverGen !== myGen) return;
      if (!startedCalled) {
        const reason = event.reason || 'Connection closed before host started';
        this.running = false;
        this.ws = null;
        this.broadcaster.stop();
        this.onLog(`Host failed: ${reason}`);
        options.onStartFailed(reason);
      } else if (this.running) {
        this.running = false;
        this.clearTimer();
        this.broadcaster.stop();
        this.ws = null;
        this.onLog(`Host stopped: ${event.reason || 'socket closed'}`);
      }
    };

    socket.onerror = () => {
      if (this.serverGen !== myGen || startedCalled) return;
      // onclose handles reporting failure
    };
  }

  broadcastState(state: RoomState): void {
    this.onStateUpdated(state);
    if (!this.running || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const encoded = ProtocolCodec.encode({ type: 'STATE', roomState: state });
    this.ws.send(JSON.stringify({ event: 'broadcast', payload: encoded }));
    void this.broadcaster.sendBeaconNow();
  }

  stop(): void {
    this.serverGen++;
    this.running = false;
    this.clearTimer();
    this.broadcaster.stop();
    this.connToPlayerId.clear();
    this.playerIdToConn.clear();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onclose = null;
      socket.onmessage = null;
      socket.onerror = null;
      try {
        socket.close(1000, 'Host stopped');
      } catch {
        // Ignore close errors
      }
    }
  }

  private clearTimer(): void {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private sendToClient(connId: string, encodedLine: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          event: 'send_to_client',
          connId,
          payload: encodedLine,
        }),
      );
    }
  }

  private closeClient(connId: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ event: 'close_client', connId }));
    }
  }

  private handleClientMessage(connId: string, line: string): void {
    const msg = ProtocolCodec.decode(line);
    if (!msg) {
      this.sendToClient(
        connId,
        ProtocolCodec.encode({ type: 'ERROR', reason: 'Malformed or unsupported message (requires v2).' }),
      );
      return;
    }

    switch (msg.type) {
      case 'JOIN': {
        const currentBound = this.connToPlayerId.get(connId);
        if (currentBound && currentBound !== msg.playerId) {
          this.sendToClient(
            connId,
            ProtocolCodec.encode({
              type: 'ERROR',
              reason: 'Cannot switch player ID on same connection.',
            }),
          );
          return;
        }
        const res = this.gameEngine.joinPlayer(msg.playerId, msg.name, {
          isHost: false,
          reconnectToken: msg.reconnectToken,
        });
        if (res.kind === 'rejected') {
          this.sendToClient(
            connId,
            ProtocolCodec.encode({ type: 'ERROR', reason: res.reason }),
          );
          this.onLog(`JOIN rejected (${msg.playerId}): ${res.reason}`);
          return;
        }

        const previousConn = this.playerIdToConn.get(msg.playerId);
        if (previousConn && previousConn !== connId) {
          this.connToPlayerId.delete(previousConn);
          this.closeClient(previousConn);
        }
        this.connToPlayerId.set(connId, msg.playerId);
        this.playerIdToConn.set(msg.playerId, connId);
        this.onLog(res.message);
        this.broadcastState(res.state);
        return;
      }

      case 'SHOOT': {
        const boundId = this.connToPlayerId.get(connId);
        if (!boundId || boundId !== msg.playerId) {
          this.sendToClient(
            connId,
            ProtocolCodec.encode({
              type: 'ERROR',
              reason: 'Unauthorized shooter ID.',
            }),
          );
          return;
        }
        const res = this.gameEngine.handleShoot(
          msg.playerId,
          msg.eventId,
          msg.targetId,
        );
        if (res.kind === 'accepted') {
          this.onLog(res.message);
          this.broadcastState(res.state);
        } else {
          this.sendToClient(
            connId,
            ProtocolCodec.encode({ type: 'ERROR', reason: res.reason }),
          );
          this.onLog(`SHOOT rejected (${msg.playerId}): ${res.reason}`);
        }
        return;
      }

      case 'LEAVE': {
        const boundId = this.connToPlayerId.get(connId);
        if (!boundId || boundId !== msg.playerId) {
          return;
        }
        this.connToPlayerId.delete(connId);
        if (this.playerIdToConn.get(boundId) === connId) {
          this.playerIdToConn.delete(boundId);
        }
        const state = this.gameEngine.removePlayer(boundId);
        this.onLog(state.lastEventSummary);
        this.broadcastState(state);
        this.closeClient(connId);
        return;
      }

      case 'PING': {
        this.sendToClient(
          connId,
          ProtocolCodec.encode({ type: 'PONG', timestampMs: msg.timestampMs }),
        );
        return;
      }

      default:
        break;
    }
  }

  private handleClientDisconnected(connId: string): void {
    const boundId = this.connToPlayerId.get(connId);
    if (!boundId) return;
    this.connToPlayerId.delete(connId);
    if (this.playerIdToConn.get(boundId) === connId) {
      this.playerIdToConn.delete(boundId);
      const state = this.gameEngine.markDisconnected(boundId);
      this.onLog(state.lastEventSummary);
      this.broadcastState(state);
    }
  }
}
