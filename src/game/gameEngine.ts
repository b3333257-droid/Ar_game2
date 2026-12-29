import {
  type ActionResult,
  GameConfig,
  GamePhase,
  isPlayerEliminated,
  type PlayerState,
  type RoomState,
} from './gameModels.ts';

/**
 * Authoritative host-side state manager (v0.2.0).
 * Preserves all v0.1.4 concurrency/security fixes:
 * - disconnect grace eviction before room capacity check
 * - host impersonation guard & reconnectToken verification
 * - Myanmar Unicode-safe name sanitization
 * - duplicate event ID rejection (bounded ring set)
 * - monotonic stateVersion
 *
 * v0.2.0 additions:
 * - Unlimited ammo (no INITIAL_AMMO or reload)
 * - HP / Dead state / 5s auto respawn / Kills / Deaths / Score
 * - Host Start Match with 3s COUNTDOWN -> ACTIVE transition
 * - tick(nowMs) driving countdown, respawn, and offline eviction
 */
export class GameEngine {
  private players = new Map<string, PlayerState>();
  private playerTokens = new Map<string, string>();
  private disconnectedAtMs = new Map<string, number>();
  private respawnAtMs = new Map<string, number>();
  private processedEventIds = new Set<string>();
  private phase: GamePhase = GamePhase.LOBBY;
  private countdownEndMs: number | null = null;
  private lastCountdownSecShown = 0;
  private lastEventSummary = 'Room created.';
  private stateVersion = 0;

  joinPlayer(
    playerId: string,
    rawName: string,
    options: {
      isHost?: boolean;
      reconnectToken?: string;
      nowMs?: number;
    } = {},
  ): ActionResult {
    const isHost = options.isHost ?? false;
    const reconnectToken = options.reconnectToken ?? '';
    const nowMs = options.nowMs ?? Date.now();

    // Bug 26 fix: evict expired offline players before checking room capacity.
    this.evictExpiredDisconnectedInternal(nowMs);

    const cleanId = playerId.trim();
    const cleanName = this.sanitizeName(rawName);
    if (!cleanId || cleanId.length > 48) {
      return { kind: 'rejected', reason: 'Invalid player ID.' };
    }
    if (!isHost && (!reconnectToken.trim() || reconnectToken.length > 128)) {
      return { kind: 'rejected', reason: 'Valid reconnect token required.' };
    }

    const existing = this.players.get(cleanId);
    if (existing) {
      if (existing.isHost && !isHost) {
        return { kind: 'rejected', reason: 'Cannot impersonate host player ID.' };
      }
      if (!isHost) {
        const savedToken = this.playerTokens.get(cleanId);
        if (!savedToken || savedToken !== reconnectToken) {
          return {
            kind: 'rejected',
            reason: 'Invalid reconnect token for player ID.',
          };
        }
      }
      const reconnected: PlayerState = {
        ...existing,
        name: cleanName,
        connected: true,
      };
      this.players.set(cleanId, reconnected);
      this.disconnectedAtMs.delete(cleanId);
      this.lastEventSummary = `${reconnected.name} reconnected.`;
      this.stateVersion++;
      return {
        kind: 'accepted',
        state: this.snapshot(nowMs),
        message: this.lastEventSummary,
      };
    }

    if (this.players.size >= GameConfig.MAX_PLAYERS) {
      return {
        kind: 'rejected',
        reason: `Room full (max ${GameConfig.MAX_PLAYERS} players).`,
      };
    }

    const newPlayer: PlayerState = {
      id: cleanId,
      name: cleanName,
      hp: GameConfig.INITIAL_HP,
      score: 0,
      kills: 0,
      deaths: 0,
      alive: true,
      respawnRemainingMs: 0,
      connected: true,
      isHost,
    };
    this.players.set(cleanId, newPlayer);
    this.disconnectedAtMs.delete(cleanId);
    this.respawnAtMs.delete(cleanId);
    if (!isHost) {
      this.playerTokens.set(cleanId, reconnectToken);
    }

    // Bug 31 fix: stay in LOBBY until host explicitly starts the match.
    this.lastEventSummary = `${newPlayer.name} joined.`;
    this.stateVersion++;
    return {
      kind: 'accepted',
      state: this.snapshot(nowMs),
      message: this.lastEventSummary,
    };
  }

  /**
   * Bug 31 + v0.2.0: explicit host-controlled LOBBY -> COUNTDOWN (3s) -> ACTIVE.
   */
  startMatch(nowMs = Date.now()): ActionResult {
    const connectedCount = this.countConnectedPlayers();
    if (connectedCount < 2) {
      return {
        kind: 'rejected',
        reason: 'Need at least 2 connected players to start.',
      };
    }
    if (this.phase === GamePhase.COUNTDOWN) {
      return { kind: 'rejected', reason: 'Countdown already in progress.' };
    }
    if (this.phase === GamePhase.ACTIVE) {
      return { kind: 'rejected', reason: 'Match is already active.' };
    }

    this.phase = GamePhase.COUNTDOWN;
    this.countdownEndMs = nowMs + GameConfig.COUNTDOWN_DURATION_MS;
    this.lastCountdownSecShown = Math.ceil(
      GameConfig.COUNTDOWN_DURATION_MS / 1000,
    );
    this.lastEventSummary = `Match starting in ${this.lastCountdownSecShown}...`;
    this.stateVersion++;
    return {
      kind: 'accepted',
      state: this.snapshot(nowMs),
      message: this.lastEventSummary,
    };
  }

  /**
   * Driven by HostServer on a 1s interval (and callable directly in unit tests).
   * Advances 3s countdown, respawns players dead for >= 5s, and evicts expired offline players.
   * Returns updated RoomState if anything changed, or null if idle.
   */
  tick(nowMs = Date.now()): RoomState | null {
    let changed = false;

    if (this.evictExpiredDisconnectedInternal(nowMs)) {
      changed = true;
    }

    if (this.phase === GamePhase.COUNTDOWN && this.countdownEndMs !== null) {
      const remainingMs = Math.max(0, this.countdownEndMs - nowMs);
      if (remainingMs === 0) {
        this.phase = GamePhase.ACTIVE;
        this.countdownEndMs = null;
        this.lastCountdownSecShown = 0;
        this.lastEventSummary = 'Match started!';
        this.stateVersion++;
        changed = true;
      } else {
        const remainingSec = Math.ceil(remainingMs / 1000);
        if (remainingSec !== this.lastCountdownSecShown) {
          this.lastCountdownSecShown = remainingSec;
          this.lastEventSummary = `Match starting in ${remainingSec}...`;
          this.stateVersion++;
          changed = true;
        }
      }
    }

    const respawnedNames: string[] = [];
    for (const [playerId, respawnTime] of Array.from(this.respawnAtMs.entries())) {
      if (nowMs < respawnTime) continue;
      const p = this.players.get(playerId);
      if (!p) {
        this.respawnAtMs.delete(playerId);
        continue;
      }
      this.players.set(playerId, {
        ...p,
        hp: GameConfig.INITIAL_HP,
        alive: true,
        respawnRemainingMs: 0,
      });
      this.respawnAtMs.delete(playerId);
      respawnedNames.push(p.name);
      changed = true;
    }

    if (respawnedNames.length > 0) {
      this.lastEventSummary =
        respawnedNames.length === 1
          ? `${respawnedNames[0]} respawned!`
          : `${respawnedNames.join(', ')} respawned!`;
      this.stateVersion++;
    }

    return changed ? this.snapshot(nowMs) : null;
  }

  markDisconnected(playerId: string, nowMs = Date.now()): RoomState {
    const existing = this.players.get(playerId);
    if (!existing || !existing.connected) {
      return this.snapshot(nowMs);
    }
    this.players.set(playerId, { ...existing, connected: false });
    this.disconnectedAtMs.set(playerId, nowMs);
    this.recomputePhase();
    this.lastEventSummary = `${existing.name} disconnected.`;
    this.stateVersion++;
    return this.snapshot(nowMs);
  }

  /**
   * Bug 26 fix: removes non-host players whose disconnect grace period has expired.
   */
  evictExpiredDisconnected(nowMs = Date.now()): RoomState | null {
    return this.evictExpiredDisconnectedInternal(nowMs)
      ? this.snapshot(nowMs)
      : null;
  }

  removePlayer(playerId: string, nowMs = Date.now()): RoomState {
    const removed = this.players.get(playerId);
    if (!removed) {
      return this.snapshot(nowMs);
    }
    this.players.delete(playerId);
    this.playerTokens.delete(playerId);
    this.disconnectedAtMs.delete(playerId);
    this.respawnAtMs.delete(playerId);
    this.recomputePhase();
    this.lastEventSummary = `${removed.name} left.`;
    this.stateVersion++;
    return this.snapshot(nowMs);
  }

  isHostPlayer(playerId: string): boolean {
    return this.players.get(playerId)?.isHost === true;
  }

  handleShoot(
    shooterId: string,
    eventId: string,
    targetId: string | null = null,
    nowMs = Date.now(),
  ): ActionResult {
    if (this.phase === GamePhase.COUNTDOWN) {
      return {
        kind: 'rejected',
        reason: 'Countdown in progress. Wait for match start.',
      };
    }
    if (this.phase !== GamePhase.ACTIVE) {
      return {
        kind: 'rejected',
        reason: 'Match not started. Host must press Start Match.',
      };
    }
    if (!eventId.trim() || eventId.length > 64) {
      return { kind: 'rejected', reason: 'Invalid event ID.' };
    }
    if (this.processedEventIds.has(eventId)) {
      return { kind: 'rejected', reason: 'Duplicate event ignored.' };
    }
    const shooter = this.players.get(shooterId);
    if (!shooter) {
      return { kind: 'rejected', reason: 'Unknown shooter.' };
    }
    if (!shooter.connected) {
      return { kind: 'rejected', reason: 'Shooter is disconnected.' };
    }
    if (isPlayerEliminated(shooter)) {
      return { kind: 'rejected', reason: 'You are dead. Respawning...' };
    }

    let target: PlayerState | undefined;
    if (targetId && targetId.trim().length > 0) {
      target = this.players.get(targetId);
    } else {
      for (const p of this.players.values()) {
        if (p.id !== shooterId && p.connected && !isPlayerEliminated(p)) {
          target = p;
          break;
        }
      }
    }

    this.recordEventId(eventId);
    this.stateVersion++;

    if (
      !target ||
      target.id === shooterId ||
      !target.connected ||
      isPlayerEliminated(target)
    ) {
      this.lastEventSummary = `${shooter.name} fired (no valid target).`;
      return {
        kind: 'accepted',
        state: this.snapshot(nowMs),
        message: this.lastEventSummary,
      };
    }

    const newHp = Math.max(0, target.hp - GameConfig.TAG_DAMAGE);
    if (newHp === 0) {
      this.players.set(target.id, {
        ...target,
        hp: 0,
        alive: false,
        deaths: target.deaths + 1,
        respawnRemainingMs: GameConfig.RESPAWN_DELAY_MS,
      });
      this.respawnAtMs.set(target.id, nowMs + GameConfig.RESPAWN_DELAY_MS);
      this.players.set(shooter.id, {
        ...shooter,
        kills: shooter.kills + 1,
        score: shooter.score + 2,
      });
      this.lastEventSummary = `${shooter.name} tagged out ${target.name}! (+2, respawn in 5s)`;
    } else {
      this.players.set(target.id, {
        ...target,
        hp: newHp,
      });
      this.players.set(shooter.id, {
        ...shooter,
        score: shooter.score + 1,
      });
      this.lastEventSummary = `${shooter.name} tagged ${target.name} (${newHp} HP left).`;
    }

    return {
      kind: 'accepted',
      state: this.snapshot(nowMs),
      message: this.lastEventSummary,
    };
  }

  resetMatch(nowMs = Date.now()): RoomState {
    const resetPlayers = new Map<string, PlayerState>();
    for (const [id, p] of this.players.entries()) {
      resetPlayers.set(id, {
        ...p,
        hp: GameConfig.INITIAL_HP,
        score: 0,
        kills: 0,
        deaths: 0,
        alive: true,
        respawnRemainingMs: 0,
      });
    }
    this.players = resetPlayers;
    this.respawnAtMs.clear();
    this.processedEventIds.clear();
    this.phase = GamePhase.LOBBY;
    this.countdownEndMs = null;
    this.lastCountdownSecShown = 0;
    this.lastEventSummary = 'Match reset. Ready in lobby.';
    this.stateVersion++;
    return this.snapshot(nowMs);
  }

  clearRoom(nowMs = Date.now()): RoomState {
    this.players.clear();
    this.playerTokens.clear();
    this.disconnectedAtMs.clear();
    this.respawnAtMs.clear();
    this.processedEventIds.clear();
    this.phase = GamePhase.LOBBY;
    this.countdownEndMs = null;
    this.lastCountdownSecShown = 0;
    this.lastEventSummary = 'Room cleared.';
    this.stateVersion++;
    return this.snapshot(nowMs);
  }

  snapshot(nowMs = Date.now()): RoomState {
    const countdownRemainingMs =
      this.phase === GamePhase.COUNTDOWN && this.countdownEndMs !== null
        ? Math.max(0, this.countdownEndMs - nowMs)
        : 0;

    return {
      version: this.stateVersion,
      phase: this.phase,
      countdownRemainingMs,
      players: Array.from(this.players.values()).map((p) => {
        const respawnEnd = this.respawnAtMs.get(p.id);
        const respawnRemainingMs =
          !p.alive && respawnEnd !== undefined
            ? Math.max(0, respawnEnd - nowMs)
            : 0;
        return {
          ...p,
          respawnRemainingMs,
        };
      }),
      lastEventSummary: this.lastEventSummary,
    };
  }

  private evictExpiredDisconnectedInternal(nowMs: number): boolean {
    const expiredIds: string[] = [];
    for (const p of this.players.values()) {
      const discAt = this.disconnectedAtMs.get(p.id);
      if (
        !p.isHost &&
        !p.connected &&
        discAt !== undefined &&
        nowMs - discAt >= GameConfig.DISCONNECT_GRACE_MS
      ) {
        expiredIds.push(p.id);
      }
    }
    if (expiredIds.length === 0) {
      return false;
    }
    for (const id of expiredIds) {
      this.players.delete(id);
      this.playerTokens.delete(id);
      this.disconnectedAtMs.delete(id);
      this.respawnAtMs.delete(id);
    }
    this.recomputePhase();
    this.lastEventSummary = `${expiredIds.length} offline player(s) expired.`;
    this.stateVersion++;
    return true;
  }

  private recomputePhase(): void {
    if (
      this.countConnectedPlayers() < 2 &&
      (this.phase === GamePhase.ACTIVE || this.phase === GamePhase.COUNTDOWN)
    ) {
      this.phase = GamePhase.LOBBY;
      this.countdownEndMs = null;
      this.lastCountdownSecShown = 0;
    }
  }

  private countConnectedPlayers(): number {
    let count = 0;
    for (const p of this.players.values()) {
      if (p.connected) count++;
    }
    return count;
  }

  private recordEventId(eventId: string): void {
    if (this.processedEventIds.size >= GameConfig.MAX_PROCESSED_EVENTS) {
      const first = this.processedEventIds.values().next();
      if (!first.done) {
        this.processedEventIds.delete(first.value);
      }
    }
    this.processedEventIds.add(eventId);
  }

  private sanitizeName(raw: string): string {
    const cleaned = raw
      .trim()
      .replace(/[^\p{L}\p{M}\p{N} _-]/gu, '')
      .replace(/\s+/g, ' ')
      .slice(0, 24);
    return cleaned.length > 0 ? cleaned : 'Player';
  }
}
