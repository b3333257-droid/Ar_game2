import { type RoomState } from '../game/gameModels.ts';
import { type NetMessage, ProtocolCodec } from './protocol.ts';

/**
 * ClientConnection ported from ClientConnection.kt over WebSocket relay.
 * Preserves JOIN confirmation before marking JOINED, 8s heartbeat PING, and
 * Protocol v1 framing.
 */
export class ClientConnection {
  private readonly onJoined: () => void;
  private readonly onStateReceived: (state: RoomState) => void;
  private readonly onDisconnected: (reason: string) => void;
  private readonly onLog: (msg: string) => void;

  private ws: WebSocket | null = null;
  private heartbeatTimer: number | null = null;
  private active = false;
  private joinedConfirmed = false;
  private disconnectNotified = false;

  constructor(callbacks: {
    onJoined: () => void;
    onStateReceived: (state: RoomState) => void;
    onDisconnected: (reason: string) => void;
    onLog: (msg: string) => void;
  }) {
    this.onJoined = callbacks.onJoined;
    this.onStateReceived = callbacks.onStateReceived;
    this.onDisconnected = callbacks.onDisconnected;
    this.onLog = callbacks.onLog;
  }

  connect(
    hostIp: string,
    port: number,
    playerId: string,
    playerName: string,
    reconnectToken: string,
  ): void {
    this.disconnect(playerId, false);
    this.active = true;
    this.joinedConfirmed = false;
    this.disconnectNotified = false;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws?role=client&host=${encodeURIComponent(hostIp)}&port=${encodeURIComponent(String(port))}&clientId=${encodeURIComponent(playerId)}`;

    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unable to connect';
      this.finishDisconnected(`Connect failed: ${reason}`);
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      if (!this.active || this.ws !== socket) return;
      this.send({
        type: 'JOIN',
        playerId,
        name: playerName,
        reconnectToken,
      });
      this.heartbeatTimer = window.setInterval(() => {
        if (!this.active || this.ws !== socket) return;
        this.send({ type: 'PING', timestampMs: Date.now() });
      }, 8000);
    };

    socket.onmessage = (event) => {
      if (!this.active || this.ws !== socket) return;
      const msg = ProtocolCodec.decode(String(event.data));
      if (!msg) return;

      switch (msg.type) {
        case 'STATE':
          if (!this.joinedConfirmed) {
            this.joinedConfirmed = true;
            this.onJoined();
          }
          this.onStateReceived(msg.roomState);
          break;
        case 'ERROR':
          this.onLog(`Host error: ${msg.reason}`);
          if (!this.joinedConfirmed) {
            this.finishDisconnected(`Join rejected: ${msg.reason}`);
          }
          break;
        case 'PONG':
          break;
        default:
          break;
      }
    };

    socket.onclose = (event) => {
      if (this.ws !== socket) return;
      this.finishDisconnected(event.reason || 'Disconnected from host.');
    };

    socket.onerror = () => {
      if (this.ws !== socket) return;
      // onclose reports reason cleanly
    };
  }

  send(msg: NetMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(ProtocolCodec.encode(msg));
    }
  }

  disconnect(playerId: string, notify = true): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(ProtocolCodec.encode({ type: 'LEAVE', playerId }));
      } catch {
        // Ignore send errors while leaving
      }
    }
    this.active = false;
    this.clearHeartbeat();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(1000, 'Left room');
      } catch {
        // Ignore close errors
      }
    }
    if (notify && !this.disconnectNotified) {
      this.disconnectNotified = true;
      this.onDisconnected('Left room.');
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private finishDisconnected(reason: string): void {
    this.active = false;
    this.clearHeartbeat();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(1000, reason);
      } catch {
        // Ignore close errors
      }
    }
    if (!this.disconnectNotified) {
      this.disconnectNotified = true;
      this.onDisconnected(reason);
    }
  }
}
