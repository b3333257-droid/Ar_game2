import express from 'express';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { GameConfig, type DiscoveryBeacon } from './src/game/gameModels.ts';
import { Protocol, ProtocolCodec } from './src/network/protocol.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const MAX_ROOM_SOCKETS = 8;

interface HostRoom {
  port: number;
  hostId: string;
  hostSocket: WebSocket;
  clients: Map<string, WebSocket>;
}

interface StoredBeacon {
  beacon: DiscoveryBeacon;
  frame: string;
  lastSeenMs: number;
}

const roomsByPort = new Map<number, HostRoom>();
const beaconsByRoomId = new Map<string, StoredBeacon>();

function detectCandidateIpv4s(): {
  preferred: string[];
  primaryIp: string;
  rawIps: Set<string>;
} {
  const preferred: string[] = [];
  const others: string[] = [];
  const rawIps = new Set<string>(['localhost', '127.0.0.1', '0.0.0.0']);
  let primaryIp = '127.0.0.1';
  let foundPreferred = false;

  const interfaces = os.networkInterfaces();
  for (const [ifaceName, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      rawIps.add(addr.address);
      const label = `${addr.address} (${ifaceName})`;
      const isLikelyHotspot =
        addr.address.startsWith('192.168.') ||
        ifaceName.startsWith('ap') ||
        ifaceName.startsWith('wlan') ||
        ifaceName.startsWith('swlan');
      if (isLikelyHotspot) {
        preferred.push(label);
        if (!foundPreferred) {
          primaryIp = addr.address;
          foundPreferred = true;
        }
      } else {
        others.push(label);
        if (primaryIp === '127.0.0.1') {
          primaryIp = addr.address;
        }
      }
    }
  }

  return {
    preferred: [...preferred, ...others],
    primaryIp,
    rawIps,
  };
}

function pruneExpiredBeacons(nowMs = Date.now()): void {
  for (const [roomId, stored] of beaconsByRoomId.entries()) {
    const roomStillOpen = roomsByPort.get(stored.beacon.port)?.hostId === roomId;
    if (!roomStillOpen || nowMs - stored.lastSeenMs > GameConfig.DISCOVERY_TTL_MS) {
      beaconsByRoomId.delete(roomId);
    }
  }
}

function safeSend(socket: WebSocket | undefined, data: string): void {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(data);
  }
}

function parseValidPort(raw: string | null): number | null {
  if (!raw || !/^\d{1,5}$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) return null;
  return parsed;
}

function closeRoomClients(room: HostRoom, reason: string): void {
  for (const clientSocket of room.clients.values()) {
    try {
      clientSocket.close(1000, reason);
    } catch {
      // Ignore close failures
    }
  }
  room.clients.clear();
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '16kb' }));

  app.get('/api/network-info', (_req, res) => {
    const { preferred } = detectCandidateIpv4s();
    const activePorts = Array.from(roomsByPort.keys());
    res.json({
      candidates: preferred.length > 0 ? preferred : ['127.0.0.1 (local)'],
      activePorts,
      discoveryPort: GameConfig.DISCOVERY_PORT,
    });
  });

  app.post('/api/rooms/beacon', (req, res) => {
    const frame = typeof req.body?.frame === 'string' ? req.body.frame : '';
    const decoded = ProtocolCodec.decodeBeacon(frame);
    if (!decoded) {
      res.status(400).json({ error: 'Invalid v2 beacon frame.' });
      return;
    }
    const activeRoom = roomsByPort.get(decoded.port);
    if (!activeRoom || activeRoom.hostId !== decoded.roomId) {
      res.status(404).json({ error: 'Active host room not found.' });
      return;
    }

    const { primaryIp } = detectCandidateIpv4s();
    const normalizedBeacon: DiscoveryBeacon = {
      ...decoded,
      hostIp: decoded.hostIp.trim() || primaryIp,
      timestampMs: Date.now(),
    };
    const normalizedFrame = ProtocolCodec.encodeBeacon(normalizedBeacon);
    beaconsByRoomId.set(normalizedBeacon.roomId, {
      beacon: normalizedBeacon,
      frame: normalizedFrame,
      lastSeenMs: Date.now(),
    });
    res.json({ ok: true });
  });

  app.delete('/api/rooms/beacon/:roomId', (req, res) => {
    const roomId = req.params.roomId;
    if (roomId) {
      beaconsByRoomId.delete(roomId);
    }
    res.json({ ok: true });
  });

  app.get('/api/rooms', (_req, res) => {
    pruneExpiredBeacons();
    const frames = Array.from(beaconsByRoomId.values()).map((entry) => entry.frame);
    res.json({
      discoveryPort: GameConfig.DISCOVERY_PORT,
      frames,
    });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: Protocol.MAX_LINE_LENGTH * 2,
  });

  wss.on('connection', (socket, req) => {
    const reqUrl = new URL(req.url ?? '/ws', `http://${req.headers.host ?? 'localhost'}`);
    const role = reqUrl.searchParams.get('role');
    const port = parseValidPort(reqUrl.searchParams.get('port'));

    if (port === null) {
      socket.close(1008, 'Invalid port (must be 1024-65535)');
      return;
    }

    if (role === 'host') {
      const hostId = (reqUrl.searchParams.get('hostId') ?? '').trim();
      if (!hostId || hostId.length > 48) {
        socket.close(1008, 'Invalid host ID');
        return;
      }

      if (roomsByPort.has(port)) {
        socket.close(1008, `Port ${port} is already hosted`);
        return;
      }

      const room: HostRoom = {
        port,
        hostId,
        hostSocket: socket,
        clients: new Map(),
      };
      roomsByPort.set(port, room);

      safeSend(socket, JSON.stringify({ event: 'host_ready', port }));

      socket.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf-8');
        if (text.length > Protocol.MAX_LINE_LENGTH * 2) return;
        let frame: {
          event?: string;
          connId?: string;
          payload?: string;
        };
        try {
          frame = JSON.parse(text);
        } catch {
          return;
        }

        if (frame.event === 'broadcast' && typeof frame.payload === 'string') {
          if (frame.payload.length > Protocol.MAX_LINE_LENGTH) return;
          for (const clientSocket of room.clients.values()) {
            safeSend(clientSocket, frame.payload);
          }
        } else if (
          frame.event === 'send_to_client' &&
          typeof frame.connId === 'string' &&
          typeof frame.payload === 'string'
        ) {
          if (frame.payload.length > Protocol.MAX_LINE_LENGTH) return;
          safeSend(room.clients.get(frame.connId), frame.payload);
        } else if (
          frame.event === 'close_client' &&
          typeof frame.connId === 'string'
        ) {
          const clientSocket = room.clients.get(frame.connId);
          room.clients.delete(frame.connId);
          if (clientSocket) {
            try {
              clientSocket.close(1000, 'Closed by host');
            } catch {
              // Ignore close failures
            }
          }
        }
      });

      const cleanupHost = () => {
        const current = roomsByPort.get(port);
        if (current === room) {
          roomsByPort.delete(port);
          beaconsByRoomId.delete(room.hostId);
          closeRoomClients(room, 'Host stopped');
        }
      };

      socket.on('close', cleanupHost);
      socket.on('error', cleanupHost);
      return;
    }

    if (role === 'client') {
      const hostTarget = (reqUrl.searchParams.get('host') ?? '').trim();
      const room = roomsByPort.get(port);
      if (!room) {
        socket.close(1008, `No host found on port ${port}`);
        return;
      }

      const { rawIps } = detectCandidateIpv4s();
      const hostMatches =
        rawIps.has(hostTarget) ||
        hostTarget === room.hostId ||
        hostTarget === String(port);
      if (!hostMatches) {
        socket.close(1008, `Host '${hostTarget}' not found on port ${port}`);
        return;
      }

      if (room.clients.size >= MAX_ROOM_SOCKETS) {
        socket.close(1013, 'Server busy');
        return;
      }

      const connId = randomUUID().slice(0, 12);
      room.clients.set(connId, socket);
      safeSend(
        room.hostSocket,
        JSON.stringify({ event: 'client_connected', connId }),
      );

      socket.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf-8');
        if (!text.trim() || text.length > Protocol.MAX_LINE_LENGTH) {
          safeSend(socket, `${Protocol.VERSION}|ERROR|Message+too+long.`);
          return;
        }
        safeSend(
          room.hostSocket,
          JSON.stringify({ event: 'client_message', connId, payload: text }),
        );
      });

      const cleanupClient = () => {
        if (room.clients.delete(connId)) {
          safeSend(
            room.hostSocket,
            JSON.stringify({ event: 'client_disconnected', connId }),
          );
        }
      };

      socket.on('close', cleanupClient);
      socket.on('error', cleanupClient);
      return;
    }

    socket.close(1008, 'Unknown role');
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`AR Laser Tag v0.2.0 server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
