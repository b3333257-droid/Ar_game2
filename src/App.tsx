import { useCallback, useEffect, useRef, useState } from 'react';
import { GameEngine } from './game/gameEngine.ts';
import {
  createInitialRoomState,
  type DiscoveryBeacon,
  GameConfig,
  GamePhase,
  type RoomState,
} from './game/gameModels.ts';
import { ClientConnection } from './network/clientConnection.ts';
import { HostServer } from './network/hostServer.ts';
import { scanRooms } from './network/roomDiscovery.ts';

enum Role {
  NONE = 'NONE',
  STARTING_HOST = 'STARTING_HOST',
  HOST = 'HOST',
  CONNECTING_CLIENT = 'CONNECTING_CLIENT',
  JOINED_CLIENT = 'JOINED_CLIENT',
}

function generateId(sliceLength?: number): string {
  const raw =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
  return sliceLength ? raw.slice(0, sliceLength) : raw;
}

function formatPhaseLabel(state: RoomState): string {
  if (state.phase === GamePhase.COUNTDOWN) {
    const sec = Math.max(1, Math.ceil(state.countdownRemainingMs / 1000));
    return `COUNTDOWN (${sec}s)`;
  }
  return state.phase;
}

function formatPlayersText(state: RoomState): string {
  if (state.players.length === 0 && state.version === 0) {
    return 'No players in room.';
  }
  const lines: string[] = [
    `Phase: ${formatPhaseLabel(state)} | v${state.version} | ${state.lastEventSummary}`,
  ];
  for (const p of state.players) {
    const roleTag = p.isHost ? '[HOST]' : '[CLIENT]';
    const connTag = p.connected ? 'ON' : 'OFF';
    const lifeTag = p.alive
      ? `HP:${p.hp}`
      : `DEAD (${Math.max(1, Math.ceil(p.respawnRemainingMs / 1000))}s)`;
    lines.push(
      `${p.name} ${roleTag} (${connTag}) | ${lifeTag} | Score:${p.score} K:${p.kills} D:${p.deaths}`,
    );
  }
  return lines.join('\n').trim();
}

export default function App() {
  const localPlayerIdRef = useRef<string>(generateId(8));
  const localReconnectTokenRef = useRef<string>(generateId());
  const gameEngineRef = useRef<GameEngine>(new GameEngine());
  const hostServerRef = useRef<HostServer | null>(null);
  const clientConnectionRef = useRef<ClientConnection | null>(null);

  const [role, setRole] = useState<Role>(Role.NONE);
  const [status, setStatus] = useState<string>('Status: Idle (Not connected)');
  const [localIpText, setLocalIpText] = useState<string>('Local IP: checking...');
  const [playerName, setPlayerName] = useState<string>('');
  const [hostIp, setHostIp] = useState<string>('');
  const [portText, setPortText] = useState<string>(String(GameConfig.DEFAULT_PORT));
  const [roomState, setRoomState] = useState<RoomState>(() =>
    createInitialRoomState(),
  );
  const [logLines, setLogLines] = useState<string[]>(['Ready.']);

  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [discoveredRooms, setDiscoveredRooms] = useState<DiscoveryBeacon[]>([]);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);

  const appendLog = useCallback((line: string) => {
    setLogLines((prev) => {
      const next = prev.length === 1 && prev[0] === 'Ready.' ? [] : [...prev];
      if (next.length >= 15) {
        next.shift();
      }
      next.push(line);
      return next;
    });
  }, []);

  const updateIpDisplay = useCallback(async () => {
    const id = localPlayerIdRef.current;
    try {
      const response = await fetch('/api/network-info');
      if (!response.ok) {
        throw new Error('Failed to fetch network info');
      }
      const data: { candidates?: string[]; discoveryPort?: number } =
        await response.json();
      const summary =
        data.candidates && data.candidates.length > 0
          ? data.candidates.join(', ')
          : 'Unavailable — enter Hotspot IP manually';
      setLocalIpText(
        `ID: ${id} | IPv4 candidates: ${summary} | UDP discovery port: ${data.discoveryPort ?? GameConfig.DISCOVERY_PORT}`,
      );
    } catch {
      setLocalIpText(
        `ID: ${id} | IPv4 candidates: 127.0.0.1 (local) | Discovery port: ${GameConfig.DISCOVERY_PORT}`,
      );
    }
  }, []);

  const leaveRoom = useCallback(() => {
    const activeHost = hostServerRef.current;
    hostServerRef.current = null;
    activeHost?.stop();

    const activeClient = clientConnectionRef.current;
    clientConnectionRef.current = null;
    activeClient?.disconnect(localPlayerIdRef.current, false);

    gameEngineRef.current.clearRoom();
    setRole(Role.NONE);
    setRoomState(createInitialRoomState());
    setStatus('Status: Idle (Not connected)');
  }, []);

  useEffect(() => {
    void updateIpDisplay();
    return () => {
      leaveRoom();
    };
  }, [updateIpDisplay, leaveRoom]);

  const parsePort = (rawPort: string): number | null => {
    const trimmed = rawPort.trim();
    if (!/^\d+$/.test(trimmed)) {
      appendLog(
        `Port must be between 1024 and 65535 (default ${GameConfig.DEFAULT_PORT}).`,
      );
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      appendLog(
        `Port must be between 1024 and 65535 (default ${GameConfig.DEFAULT_PORT}).`,
      );
      return null;
    }
    return parsed;
  };

  const handleStartHosting = () => {
    const port = parsePort(portText);
    if (port === null) return;

    const name = playerName.trim().length > 0 ? playerName : 'Host';
    leaveRoom();
    setRole(Role.STARTING_HOST);
    setStatus(`Creating room on port ${port}...`);
    void updateIpDisplay();

    // Bug 30 fix: guard ALL host callbacks against stale server instances.
    const server = new HostServer(
      gameEngineRef.current,
      (state) => {
        if (hostServerRef.current !== server) return;
        setRoomState(state);
      },
      (msg) => {
        if (hostServerRef.current !== server) return;
        appendLog(msg);
      },
    );

    hostServerRef.current = server;
    server.start({
      port,
      hostPlayerId: localPlayerIdRef.current,
      hostPlayerName: name,
      onStarted: (initialState) => {
        if (hostServerRef.current !== server) return;
        setRole(Role.HOST);
        setRoomState(initialState);
        setStatus(`Hosting room on port ${port} (broadcasting every 1.5s)`);
      },
      onStartFailed: (reason) => {
        if (hostServerRef.current !== server) return;
        hostServerRef.current = null;
        setRole(Role.NONE);
        setStatus(`Host failed: ${reason}`);
      },
    });
  };

  const connectToRoom = (targetIp: string, port: number) => {
    const name = playerName.trim().length > 0 ? playerName : 'Player';
    leaveRoom();
    setRole(Role.CONNECTING_CLIENT);
    setStatus(`Connecting to ${targetIp}:${port}...`);

    // Bug 30 fix: guard ALL client callbacks against stale client instances.
    let clientRefLocal: ClientConnection | null = null;
    const client = new ClientConnection({
      onJoined: () => {
        if (clientConnectionRef.current !== clientRefLocal) return;
        setRole((prev) =>
          prev === Role.CONNECTING_CLIENT ? Role.JOINED_CLIENT : prev,
        );
        setStatus(`Joined room at ${targetIp}:${port}`);
      },
      onStateReceived: (state) => {
        if (clientConnectionRef.current !== clientRefLocal) return;
        setRoomState(state);
      },
      onDisconnected: (reason) => {
        if (clientConnectionRef.current !== clientRefLocal) return;
        appendLog(reason);
        clientConnectionRef.current = null;
        setRole(Role.NONE);
        setStatus('Disconnected');
      },
      onLog: (msg) => {
        if (clientConnectionRef.current !== clientRefLocal) return;
        appendLog(msg);
      },
    });

    clientRefLocal = client;
    clientConnectionRef.current = client;
    client.connect(
      targetIp,
      port,
      localPlayerIdRef.current,
      name,
      localReconnectTokenRef.current,
    );
  };

  const handleFindRooms = async () => {
    if (role !== Role.NONE) return;
    setIsSearching(true);
    setStatus('Searching for rooms...');
    appendLog(`Scanning discovery beacons (port ${GameConfig.DISCOVERY_PORT})...`);
    try {
      const rooms = await scanRooms();
      setDiscoveredRooms(rooms);
      if (rooms.length === 0) {
        setSelectedRoomId(null);
        setStatus('Status: No rooms found (Try again or use Manual IP)');
        appendLog('No active rooms found.');
      } else {
        setSelectedRoomId((prev) =>
          prev && rooms.some((r) => r.roomId === prev) ? prev : rooms[0].roomId,
        );
        setStatus(`Found ${rooms.length} room(s) — select one and join`);
        appendLog(`Found ${rooms.length} room(s).`);
      }
    } catch {
      setStatus('Status: Room scan failed');
      appendLog('Room scan failed.');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSelectRoom = (room: DiscoveryBeacon) => {
    setSelectedRoomId(room.roomId);
    setHostIp(room.hostIp);
    setPortText(String(room.port));
  };

  const handleJoinSelectedRoom = () => {
    const selected = discoveredRooms.find((r) => r.roomId === selectedRoomId);
    if (!selected) {
      appendLog('Select a discovered room first.');
      return;
    }
    setHostIp(selected.hostIp);
    setPortText(String(selected.port));
    connectToRoom(selected.hostIp, selected.port);
  };

  const handleJoinManual = () => {
    const targetIp = hostIp.trim();
    if (!targetIp) {
      appendLog('Enter host IP address manually first.');
      return;
    }
    const port = parsePort(portText);
    if (port === null) return;
    connectToRoom(targetIp, port);
  };

  const handleStartMatch = () => {
    if (role !== Role.HOST) return;
    const result = gameEngineRef.current.startMatch();
    if (result.kind === 'accepted') {
      appendLog(result.message);
      hostServerRef.current?.broadcastState(result.state);
    } else {
      appendLog(`Start rejected: ${result.reason}`);
    }
  };

  const handleShoot = () => {
    const eventId = generateId(12);
    if (role === Role.HOST) {
      const result = gameEngineRef.current.handleShoot(
        localPlayerIdRef.current,
        eventId,
        null,
      );
      if (result.kind === 'accepted') {
        appendLog(result.message);
        hostServerRef.current?.broadcastState(result.state);
      } else {
        appendLog(`Shoot rejected: ${result.reason}`);
      }
    } else if (role === Role.JOINED_CLIENT) {
      clientConnectionRef.current?.send({
        type: 'SHOOT',
        playerId: localPlayerIdRef.current,
        eventId,
        targetId: null,
      });
    } else {
      appendLog('Cannot shoot before joining an active room.');
    }
  };

  const handleResetMatch = () => {
    if (role !== Role.HOST) return;
    const state = gameEngineRef.current.resetMatch();
    appendLog(state.lastEventSummary);
    hostServerRef.current?.broadcastState(state);
  };

  const active = role !== Role.NONE;
  const isHost = role === Role.HOST;
  const isMatchActive = roomState.phase === GamePhase.ACTIVE;
  const isCountdown = roomState.phase === GamePhase.COUNTDOWN;
  const connectedPlayers = roomState.players.filter((p) => p.connected).length;
  const localPlayer = roomState.players.find(
    (p) => p.id === localPlayerIdRef.current,
  );
  const localAlive = localPlayer ? localPlayer.alive : true;

  const canHost = !active;
  const canFind = !active && !isSearching;
  const canJoinSelected =
    !active &&
    selectedRoomId !== null &&
    discoveredRooms.some((r) => r.roomId === selectedRoomId);
  const canJoinManual = !active;
  const canStartMatch =
    isHost && !isMatchActive && !isCountdown && connectedPlayers >= 2;
  const canShoot =
    (isHost || role === Role.JOINED_CLIENT) && isMatchActive && localAlive;
  const canReset = isHost;
  const canLeave = active;

  const buttonBase =
    'rounded px-3 py-2.5 text-sm font-medium uppercase tracking-wide transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40';
  const buttonStyle = `${buttonBase} bg-[#27334A] text-[#F1F5F9] hover:bg-[#32415E]`;
  const primaryButtonStyle = `${buttonBase} bg-[#22D3EE] text-[#101622] font-semibold hover:bg-[#38E1F8]`;
  const dangerButtonStyle = `${buttonBase} bg-[#3B2229] text-[#F87171] hover:bg-[#4E2A34]`;

  return (
    <div className="min-h-screen w-full bg-[#101622] text-[#F1F5F9]">
      <main className="mx-auto flex w-full max-w-xl flex-col p-4">
        <h1 className="text-[24px] font-bold leading-tight text-[#22D3EE]">
          AR Laser Tag
        </h1>
        <p className="mt-1 text-[13px] text-[#94A3B8]">
          Offline Local Hotspot Prototype (v0.2.0 — Unlimited Ammo)
        </p>

        <div className="mt-4 rounded bg-[#1A2436] p-3 text-[14px] text-[#F1F5F9]">
          {status}
        </div>

        <input
          type="text"
          value={playerName}
          onChange={(e) => setPlayerName(e.target.value)}
          maxLength={16}
          placeholder="Player name"
          aria-label="Player name"
          className="mt-3 w-full rounded bg-[#1A2436] p-3 text-[14px] text-[#F1F5F9] placeholder-[#94A3B8] outline-none focus:ring-1 focus:ring-[#22D3EE]"
        />

        <div className="mt-3 grid grid-cols-2 gap-3">
          <button
            type="button"
            disabled={!canHost}
            onClick={handleStartHosting}
            className={primaryButtonStyle}
          >
            Create Room
          </button>
          <button
            type="button"
            disabled={!canFind}
            onClick={() => void handleFindRooms()}
            className={buttonStyle}
          >
            {isSearching ? 'Searching...' : 'Find Rooms (Auto)'}
          </button>
        </div>

        <div className="mt-3 rounded bg-[#1A2436] p-3">
          <div className="text-[12px] font-semibold uppercase tracking-wide text-[#94A3B8]">
            Discovered Rooms ({discoveredRooms.length})
          </div>
          {discoveredRooms.length === 0 ? (
            <p className="mt-1.5 text-[13px] text-[#94A3B8]">
              No rooms found yet. Tap Find Rooms (Auto).
            </p>
          ) : (
            <div className="mt-2 flex flex-col gap-2">
              {discoveredRooms.map((room) => {
                const isSelected = room.roomId === selectedRoomId;
                return (
                  <button
                    key={room.roomId}
                    type="button"
                    onClick={() => handleSelectRoom(room)}
                    className={`w-full rounded px-3 py-2 text-left text-[13px] transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-[#22D3EE]/20 ring-1 ring-[#22D3EE] text-[#F1F5F9]'
                        : 'bg-[#101622] text-[#94A3B8] hover:text-[#F1F5F9]'
                    }`}
                  >
                    <div className="flex items-center justify-between font-medium text-[#F1F5F9]">
                      <span>{room.hostName}</span>
                      <span className="text-[12px] text-[#22D3EE]">
                        {room.playerCount}/{room.maxPlayers} | {room.phase}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-[12px] text-[#94A3B8]">
                      {room.hostIp}:{room.port}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
          <button
            type="button"
            disabled={!canJoinSelected}
            onClick={handleJoinSelectedRoom}
            className={`${buttonStyle} mt-2.5 w-full`}
          >
            Join Selected Room
          </button>
        </div>

        {isCountdown && (
          <div className="mt-3 rounded bg-[#1A2436] p-3 text-center text-[22px] font-bold text-[#22D3EE]">
            Match starts in {Math.max(1, Math.ceil(roomState.countdownRemainingMs / 1000))}...
          </div>
        )}

        {active && isMatchActive && localPlayer && !localPlayer.alive && (
          <div className="mt-3 rounded bg-[#3B2229] p-3 text-center text-[15px] font-semibold text-[#F87171]">
            You are eliminated — respawning in{' '}
            {Math.max(1, Math.ceil(localPlayer.respawnRemainingMs / 1000))}s
          </div>
        )}

        <div className="mt-3 grid grid-cols-2 gap-3">
          <button
            type="button"
            disabled={!canShoot}
            onClick={handleShoot}
            className={buttonStyle}
          >
            Test Shoot (∞)
          </button>
          <button
            type="button"
            disabled={!canReset}
            onClick={handleResetMatch}
            className={buttonStyle}
          >
            Reset Match
          </button>
        </div>

        <button
          type="button"
          disabled={!canStartMatch}
          onClick={handleStartMatch}
          className={`${buttonStyle} mt-2 w-full`}
        >
          Start Match (3s Countdown)
        </button>

        <button
          type="button"
          disabled={!canLeave}
          onClick={leaveRoom}
          className={`${dangerButtonStyle} mt-2 w-full`}
        >
          Leave / Stop
        </button>

        <h2 className="mt-4 text-[15px] font-bold text-[#22D3EE]">
          Players (Authoritative State)
        </h2>
        <pre className="mt-1.5 whitespace-pre-wrap break-words rounded bg-[#1A2436] p-3 font-mono text-[13px] text-[#F1F5F9]">
          {formatPlayersText(roomState)}
        </pre>

        <button
          type="button"
          onClick={() => setShowAdvanced((prev) => !prev)}
          className="mt-4 w-full rounded bg-[#1A2436] px-3 py-2 text-left text-[13px] font-medium text-[#94A3B8] hover:text-[#F1F5F9] cursor-pointer"
        >
          {showAdvanced ? '▾ Advanced / Manual IP' : '▸ Advanced / Manual IP'}
        </button>

        {showAdvanced && (
          <div className="mt-2 flex flex-col gap-2 rounded bg-[#1A2436]/70 p-3">
            <p className="break-words text-[12px] text-[#94A3B8]">
              {localIpText}
            </p>
            <input
              type="text"
              value={hostIp}
              onChange={(e) => setHostIp(e.target.value)}
              placeholder="Host IP (for client)"
              aria-label="Host IP (for client)"
              className="w-full rounded bg-[#101622] p-2.5 text-[14px] text-[#F1F5F9] placeholder-[#94A3B8] outline-none focus:ring-1 focus:ring-[#22D3EE]"
            />
            <input
              type="text"
              inputMode="numeric"
              value={portText}
              onChange={(e) => setPortText(e.target.value)}
              maxLength={5}
              placeholder="Port (default 45454)"
              aria-label="Port (default 45454)"
              className="w-full rounded bg-[#101622] p-2.5 text-[14px] text-[#F1F5F9] placeholder-[#94A3B8] outline-none focus:ring-1 focus:ring-[#22D3EE]"
            />
            <button
              type="button"
              disabled={!canJoinManual}
              onClick={handleJoinManual}
              className={buttonStyle}
            >
              Join Room (Manual)
            </button>

            <h3 className="mt-2 text-[13px] font-bold text-[#22D3EE]">
              Event Log
            </h3>
            <pre className="whitespace-pre-wrap break-words rounded bg-[#101622] p-2.5 font-mono text-[12px] text-[#94A3B8]">
              {logLines.join('\n')}
            </pre>
          </div>
        )}
      </main>
    </div>
  );
}
