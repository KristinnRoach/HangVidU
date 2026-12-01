import { DurableObject } from 'cloudflare:workers';
import {
  ENDPOINT_REPLACED_ERROR,
  isClientMessage,
  REPLACED_CLOSE_CODE,
  ROOM_FULL_ERROR,
  ROOM_MEMBER_LIMIT,
  type ClientMessage,
  type PeerId,
  type PresenceData,
  type PresenceMember,
  type RelayChannel,
  type ServerMessage,
} from '../../../../shared/signaling/protocol';

/** Survives hibernation via ws.serializeAttachment(). */
interface SocketState {
  ownerUid?: string;
  peerId: PeerId | null;
  data?: PresenceData;
  joinedAt?: number;
  /** Admitted with `evicted: true`; cleared by the client's next message. */
  evictionPending?: true;
}

/** Held in storage across a brief silent disconnect so ICE recovery can finish
 * without other peers tearing down live RTCPeerConnections. */
interface PendingDrop {
  ownerUid: string;
  peerId: PeerId;
  data?: PresenceData;
  joinedAt: number;
  expiresAt: number;
  evictionPending?: true;
}

interface DurableState {
  /** Explicit leaves replayed to sockets that connect afterwards, oldest first. */
  departures: [PeerId, number][];
  pendingDrops: PendingDrop[];
}

type JoinMessage = Extract<ClientMessage, { t: 'join' }>;
type Admission = { error: string } | { evicted: boolean; joinedAt: number };

/** How long a silently dropped socket keeps its room slot before peers are
 * told it dropped. Covers typical Wi-Fi/cellular reconnect backoff. */
export const DROP_GRACE_MS = 8_000;
/** How long an explicit leave is replayed to sockets that connect afterwards. */
const DEPARTURE_REPLAY_MS = 30_000;
// Bound storage and snapshot size even under repeated guest-ID join/leave churn.
const MAX_RECENT_DEPARTURES = 256;
const DEPARTURES_KEY = 'recent-departures';
const PENDING_DROPS_KEY = 'pending-drops';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Endpoints use `uid:uuid`, so the account is bound to the ID. A bare UID is
 * still accepted from clients that predate per-endpoint IDs. */
function ownsPeerId(ownerUid: string, peerId: PeerId): boolean {
  if (peerId === ownerUid) return true;
  const prefix = `${ownerUid}:`;
  return (
    peerId.startsWith(prefix) && UUID_PATTERN.test(peerId.slice(prefix.length))
  );
}

async function writeIfChanged(
  storage: DurableObjectTransaction,
  key: string,
  stored: unknown[],
  next: unknown[],
): Promise<boolean> {
  if (JSON.stringify(next) === JSON.stringify(stored)) return false;
  if (next.length) await storage.put(key, next);
  else await storage.delete(key);
  return true;
}

/**
 * One instance per room (keyed by roomId). A dumb relay:
 *   - admits up to ROOM_MEMBER_LIMIT accounts, one joined endpoint each
 *   - tracks presence (live sockets + endpoints within their drop-grace window)
 *   - forwards `relay` messages to the addressed peer
 * It never inspects SDP/ICE contents, and treats presence `data` as opaque.
 * Recent explicit departures and pending drop-grace slots are persisted so they
 * survive hibernation and eviction; one shared alarm prunes both.
 */
export class SignalingRoom extends DurableObject<Env> {
  private joinSequence = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Hibernating sockets can survive a code upgrade. Retire legacy sockets
    // before any snapshot, routing lookup or ownership check can trust them.
    let removedLegacyPeer = false;
    for (const ws of this.ctx.getWebSockets()) {
      if (this.getSocketState(ws).ownerUid) continue;
      removedLegacyPeer = this.clearSocketPresence(ws) || removedLegacyPeer;
      ws.close(4001, 'reconnect to authenticate');
    }
    // Earlier releases let an account join from several endpoints. Keep its
    // newest one, as a fresh join would.
    const owners = new Set<string | undefined>();
    const newestFirst = this.joinedSockets().sort(
      (a, b) =>
        (this.getSocketState(b).joinedAt ?? 0) -
        (this.getSocketState(a).joinedAt ?? 0),
    );
    for (const ws of newestFirst) {
      const { ownerUid } = this.getSocketState(ws);
      if (owners.has(ownerUid)) {
        this.retire(ws);
        removedLegacyPeer = true;
      } else {
        owners.add(ownerUid);
      }
    }
    if (removedLegacyPeer) {
      this.ctx.blockConcurrencyWhile(() => this.broadcastCurrentPeers());
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const ownerUid = request.headers.get('X-Hangvidu-Signaling-Uid');
    if (!ownerUid) return new Response('Unauthorized', { status: 401 });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    // Accept first, then attach state (serializeAttachment requires an
    // already-accepted hibernatable socket). peerId is unknown until `join`.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      ownerUid,
      peerId: null,
    } satisfies SocketState);

    // Watchers (connected, not joined) also receive the current presence.
    const { departures, pendingDrops, expiredPeerIds } =
      await this.updateDurableState();
    const peers = this.presenceMembers(pendingDrops);
    if (expiredPeerIds.length) {
      this.broadcastPeers(pendingDrops, undefined, server);
    }
    const departed = departures
      .map(([peerId]) => peerId)
      .filter((peerId) => !peers.some((member) => member.peerId === peerId));
    this.send(server, {
      t: 'peers',
      peers,
      ...(departed.length ? { departed } : {}),
    });

    // Echo the auth subprotocol; browsers abort the handshake if the server
    // does not confirm one of the offered subprotocols.
    const headers: HeadersInit = {};
    if (
      (request.headers.get('Sec-WebSocket-Protocol') ?? '').includes('bearer')
    ) {
      headers['Sec-WebSocket-Protocol'] = 'bearer';
    }
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  async webSocketMessage(
    ws: WebSocket,
    raw: string | ArrayBuffer,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(typeof raw === 'string' ? raw : '');
    } catch {
      return this.sendError(ws, 'invalid JSON');
    }
    if (!isClientMessage(parsed)) {
      return this.sendError(ws, 'unknown message');
    }

    const state = this.getSocketState(ws);
    // Pre-upgrade sockets have no verified owner. Do not infer one from an ID.
    if (!state.ownerUid) {
      this.setPeerState(ws, { peerId: null });
      ws.close(4001, 'reconnect to authenticate');
      return;
    }
    const ownerUid = state.ownerUid;
    const message = parsed as ClientMessage;
    // A resuming client holds every send until it has applied the `joined`
    // ack, so any later message confirms an eviction reset. Until then, a
    // resume after another drop must report the eviction again.
    if (state.evictionPending && message.t !== 'join') {
      const { peerId, data, joinedAt } = state;
      this.setPeerState(ws, { peerId, data, joinedAt });
    }
    switch (message.t) {
      case 'join':
        return this.join(ws, ownerUid, message);
      case 'leave': {
        // Explicit leave: tag the departing peer as `left` on the same snapshot
        // where it drops out of presence, so the client can distinguish an
        // intentional hangup from a silent drop (socket close/error → dropped).
        const { peerId } = this.getSocketState(ws);
        this.clearPeerPresence(peerId);
        const { pendingDrops } = await this.updateDurableState((state) =>
          peerId
            ? {
                departures: [
                  ...state.departures.filter(([id]) => id !== peerId),
                  [peerId, Date.now()] as [PeerId, number],
                ].slice(-MAX_RECENT_DEPARTURES),
                pendingDrops: state.pendingDrops.filter(
                  (drop) => drop.peerId !== peerId,
                ),
              }
            : undefined,
        );
        this.broadcastPeers(pendingDrops, peerId ? [peerId] : undefined);
        return;
      }
      case 'presence': {
        // Update self-asserted presence data; ignore until joined (no identity
        // to attach it to). Re-broadcast so a data-only change (e.g. mute
        // toggle) reaches every member, including the sender.
        const { peerId, joinedAt } = this.getSocketState(ws);
        if (!peerId) return this.sendError(ws, 'join before setting presence');
        this.setPeerState(ws, {
          peerId,
          data: message.data,
          joinedAt,
        });
        await this.broadcastCurrentPeers();
        return;
      }
      case 'relay':
        return this.relay(ws, message.to, message.channel, message.data);
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    await this.handleSilentSocketDrop(ws);
    try {
      if (code === 1005 || code === 1006) ws.close();
      else ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.handleSilentSocketDrop(ws);
  }

  // --- internals ---

  private async join(
    ws: WebSocket,
    ownerUid: string,
    message: JoinMessage,
  ): Promise<void> {
    const { peerId, requestId } = message;
    // Checked even when the ID is vacant, so a first registration cannot
    // squat another account's ID.
    if (!ownsPeerId(ownerUid, peerId))
      return this.sendError(ws, 'unauthorized peerId', requestId);

    // One endpoint per account: this join takes over the account's slot and
    // join order from its previous socket or drop-grace slot, whether that is
    // the same endpoint reconnecting or another window or device.
    const previousLive = this.joinedSockets().filter(
      (other) =>
        other !== ws && this.getSocketState(other).ownerUid === ownerUid,
    );
    let admission!: Admission;
    const { pendingDrops, expiredPeerIds } = await this.updateDurableState(
      (state) => {
        admission = this.decideAdmission(
          ws,
          ownerUid,
          message,
          previousLive,
          state.pendingDrops,
        );
        if ('error' in admission) return;
        return {
          departures: state.departures.filter(([id]) => id !== peerId),
          pendingDrops: state.pendingDrops.filter(
            (drop) => drop.ownerUid !== ownerUid,
          ),
        };
      },
    );

    if ('error' in admission) {
      if (expiredPeerIds.length) this.broadcastPeers(pendingDrops);
      return this.sendError(ws, admission.error, requestId);
    }

    for (const other of previousLive) this.retire(other);
    const preAdmissionPeers = expiredPeerIds.includes(peerId)
      ? this.presenceMembers(pendingDrops)
      : null;
    this.setPeerState(ws, {
      peerId,
      data: message.data,
      joinedAt: admission.joinedAt,
      ...(admission.evicted ? { evictionPending: true as const } : {}),
    });

    // Deliver the presence snapshot and join ack to this socket before
    // notifying other sockets, so an evicted client resets stale local pairs
    // before peers can react with fresh offers.
    const payload: ServerMessage = {
      t: 'peers',
      peers: this.presenceMembers(pendingDrops),
    };
    this.send(ws, payload);
    this.send(ws, {
      t: 'joined',
      peerId,
      ...(requestId ? { requestId } : {}),
      ...(admission.evicted ? { evicted: true } : {}),
    });
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      if (preAdmissionPeers) {
        this.send(other, { t: 'peers', peers: preAdmissionPeers });
      }
      this.send(other, payload);
    }
  }

  private decideAdmission(
    ws: WebSocket,
    ownerUid: string,
    message: JoinMessage,
    previousLive: WebSocket[],
    pendingDrops: PendingDrop[],
  ): Admission {
    const previousDrops = pendingDrops.filter(
      (drop) => drop.ownerUid === ownerUid,
    );
    const previousEntries = [
      ...previousLive.map((other) => this.getSocketState(other)),
      ...previousDrops,
    ];

    // A resuming endpoint was offline while another endpoint took over.
    if (
      message.resume &&
      previousEntries.some((entry) => entry.peerId !== message.peerId)
    ) {
      return { error: ENDPOINT_REPLACED_ERROR };
    }

    const otherOwners = new Set<string>();
    for (const other of this.joinedSockets()) {
      const otherOwner = this.getSocketState(other).ownerUid;
      if (other !== ws && otherOwner && otherOwner !== ownerUid) {
        otherOwners.add(otherOwner);
      }
    }
    for (const drop of pendingDrops) {
      if (drop.ownerUid !== ownerUid) otherOwners.add(drop.ownerUid);
    }
    if (otherOwners.size >= ROOM_MEMBER_LIMIT)
      return { error: ROOM_FULL_ERROR };

    const priorEntries = [this.getSocketState(ws), ...previousEntries];
    const priorSelves = priorEntries.filter(
      (entry) => entry.peerId === message.peerId,
    );
    const evicted = Boolean(
      message.resume &&
      (!priorSelves.length ||
        priorSelves.some((entry) => entry.evictionPending)),
    );
    const heldOrders = priorEntries.flatMap((entry) => entry.joinedAt ?? []);
    const joinedAt = heldOrders.length
      ? Math.min(...heldOrders)
      : this.nextJoinOrder();
    return { evicted, joinedAt };
  }

  private async handleSilentSocketDrop(ws: WebSocket): Promise<void> {
    const { ownerUid, peerId, data, joinedAt, evictionPending } =
      this.getSocketState(ws);
    if (!peerId || !ownerUid) return;
    // Clear synchronously so a duplicate error/close callback cannot record
    // the drop twice and relay routing stops targeting the closed socket.
    this.clearSocketPresence(ws);
    const accountStillLive = this.joinedSockets().some(
      (other) => this.getSocketState(other).ownerUid === ownerUid,
    );

    const { pendingDrops, expiredPeerIds } = await this.updateDurableState(
      (state) => {
        if (accountStillLive) return;
        const drop: PendingDrop = {
          ownerUid,
          peerId,
          ...(data !== undefined ? { data } : {}),
          joinedAt: joinedAt ?? this.nextJoinOrder(),
          expiresAt: Date.now() + DROP_GRACE_MS,
          ...(evictionPending ? { evictionPending } : {}),
        };
        return {
          pendingDrops: [
            ...state.pendingDrops.filter(
              (entry) => entry.ownerUid !== ownerUid,
            ),
            drop,
          ],
        };
      },
    );
    if (expiredPeerIds.length) this.broadcastPeers(pendingDrops);
  }

  private relay(
    from: WebSocket,
    to: PeerId,
    channel: RelayChannel,
    data: unknown,
  ): void {
    const fromPeerId = this.getSocketState(from).peerId;
    if (!fromPeerId) return this.sendError(from, 'join before relaying');

    const target = this.findSocket(to);
    if (!target) return; // peer not present; drop silently (ephemeral)

    this.send(target, {
      t: 'relay',
      from: fromPeerId,
      channel,
      data,
    });
  }

  private async broadcastCurrentPeers(): Promise<void> {
    const { pendingDrops } = await this.updateDurableState();
    this.broadcastPeers(pendingDrops);
  }

  private broadcastPeers(
    pendingDrops: PendingDrop[],
    departed?: PeerId[],
    exclude?: WebSocket,
  ): void {
    const payload: ServerMessage = {
      t: 'peers',
      peers: this.presenceMembers(pendingDrops),
      ...(departed && departed.length ? { departed } : {}),
    };
    // All sockets, including watchers — see the connect-time snapshot note.
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== exclude) this.send(ws, payload);
    }
  }

  /** Joined peers in join order, with their presence data. Includes endpoints
   * held in their drop-grace window so peers don't tear down live WebRTC
   * connections on brief network switches. The local peer is included (its own
   * socket is in getWebSockets()), so self mute toggles round-trip back. */
  private presenceMembers(pendingDrops: PendingDrop[]): PresenceMember[] {
    const live = this.ctx
      .getWebSockets()
      .map((ws) => this.getSocketState(ws))
      .filter((state) => state.peerId !== null);
    const liveOwners = new Set(live.map((state) => state.ownerUid));
    const held = pendingDrops.filter((drop) => !liveOwners.has(drop.ownerUid));

    return [...live, ...held]
      .sort((a, b) => (a.joinedAt ?? 0) - (b.joinedAt ?? 0))
      .map(({ peerId, data }) =>
        data
          ? { peerId: peerId as PeerId, data }
          : { peerId: peerId as PeerId },
      );
  }

  private joinedSockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => this.getSocketState(ws).peerId !== null);
  }

  /** Prunes expired drop-grace slots (broadcasting removals) and expired
   * departure replay records, even in rooms with no further socket traffic. */
  async alarm(): Promise<void> {
    const { pendingDrops, expiredPeerIds } = await this.updateDurableState();
    if (expiredPeerIds.length) this.broadcastPeers(pendingDrops);
  }

  /** The single read-modify-write path for durable state. Prunes expired
   * entries, applies `update` (which returns only the parts it replaces),
   * writes the keys whose contents changed, and points the shared alarm at the
   * earliest remaining expiry. */
  private updateDurableState(
    update?: (state: DurableState) => Partial<DurableState> | undefined,
  ): Promise<DurableState & { expiredPeerIds: PeerId[] }> {
    return this.ctx.storage.transaction(async (storage) => {
      const [storedDepartures = [], storedDrops = []] = await Promise.all([
        storage.get<[PeerId, number][]>(DEPARTURES_KEY),
        storage.get<PendingDrop[]>(PENDING_DROPS_KEY),
      ]);
      const now = Date.now();
      const pruned: DurableState = {
        departures: storedDepartures.filter(
          ([, leftAt]) => leftAt > now - DEPARTURE_REPLAY_MS,
        ),
        pendingDrops: storedDrops.filter((drop) => drop.expiresAt > now),
      };
      const expiredPeerIds = storedDrops
        .filter((drop) => drop.expiresAt <= now)
        .map((drop) => drop.peerId);
      const next: DurableState = { ...pruned, ...update?.(pruned) };

      const departuresChanged = await writeIfChanged(
        storage,
        DEPARTURES_KEY,
        storedDepartures,
        next.departures,
      );
      const dropsChanged = await writeIfChanged(
        storage,
        PENDING_DROPS_KEY,
        storedDrops,
        next.pendingDrops,
      );
      if (departuresChanged || dropsChanged) {
        const nextAlarm = Math.min(
          next.departures.length
            ? next.departures[0][1] + DEPARTURE_REPLAY_MS
            : Infinity,
          ...next.pendingDrops.map((drop) => drop.expiresAt),
        );
        if (Number.isFinite(nextAlarm)) await storage.setAlarm(nextAlarm);
        else await storage.deleteAlarm();
      }
      return { ...next, expiredPeerIds };
    });
  }

  private findSocket(peerId: PeerId): WebSocket | undefined {
    return this.joinedSockets().find(
      (ws) => this.getSocketState(ws).peerId === peerId,
    );
  }

  /** Detach first, so the delayed close callback cannot broadcast stale presence. */
  private retire(ws: WebSocket): void {
    this.clearSocketPresence(ws);
    try {
      ws.close(REPLACED_CLOSE_CODE, 'replaced by newer connection');
    } catch {
      // Already closing.
    }
  }

  private clearPeerPresence(peerId: PeerId | null): void {
    if (!peerId) return;
    for (const ws of this.ctx.getWebSockets()) {
      if (this.getSocketState(ws).peerId === peerId) {
        this.clearSocketPresence(ws);
      }
    }
  }

  /** Clear the peer registration while retaining the authenticated owner.
   * A replaced socket is already detached and must not emit a stale presence
   * snapshot when its delayed close/error callback arrives. */
  private clearSocketPresence(ws: WebSocket): boolean {
    if (!this.getSocketState(ws).peerId) return false;
    this.setPeerState(ws, { peerId: null });
    return true;
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Socket closing; presence rebroadcast on close handles cleanup.
    }
  }

  private sendError(ws: WebSocket, message: string, requestId?: string): void {
    this.send(ws, { t: 'error', message, ...(requestId ? { requestId } : {}) });
  }

  private getSocketState(ws: WebSocket): SocketState {
    return (
      (ws.deserializeAttachment() as SocketState | null) ?? { peerId: null }
    );
  }

  private setPeerState(
    ws: WebSocket,
    state: Omit<SocketState, 'ownerUid'>,
  ): void {
    // Authentication is immutable for this socket. Replace peer state entirely
    // so leave/replacement cannot retain old presence data or join ordering.
    ws.serializeAttachment({
      ...state,
      ownerUid: this.getSocketState(ws).ownerUid,
    });
  }

  private nextJoinOrder(): number {
    this.joinSequence = (this.joinSequence + 1) % 1000;
    return Date.now() * 1000 + this.joinSequence;
  }
}
