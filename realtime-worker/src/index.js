const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_AUTO_ROWS = 300;
const MAX_PREVIEW_ROWS = 100;
export const DRAG_LOCK_TTL_MS = 5_000;
export const DRAG_LOCK_RENEW_WINDOW_MS = 2_000;
export const PENDING_RELEASE_TTL_MS = 30_000;

function cleanText(value, max = 120) {
  const text = String(value ?? '').trim();
  return text ? text.slice(0, max) : '';
}

function cleanAirport(value) {
  const airport = cleanText(value, 4).toUpperCase();
  return /^(VTBD|VTBS|VTCC|VTSP)$/.test(airport) ? airport : '';
}

function cleanIso(value) {
  const millis = new Date(String(value ?? '')).getTime();
  return Number.isFinite(millis) ? new Date(millis).toISOString() : '';
}

function socketMeta(socket) {
  try { return socket.deserializeAttachment() || {}; } catch { return {}; }
}

export function commitRevision(value) {
  const revision = Number(value);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
}

export function incomingCommitIsNewer(incoming, current) {
  const incomingRevision = commitRevision(incoming?.revision);
  return incomingRevision > 0 && incomingRevision > commitRevision(current?.revision);
}

// Regional forecasts lock in the shared room, not in the browser that joined first.
export function canonicalAutoArrival(item, previous, airport) {
  const id = cleanText(item?.id, 180), predictedIawpAt = cleanIso(item?.predictedIawpAt);
  if (!id.startsWith(airport + ':') || !predictedIawpAt) return null;
  if (!['VTCC', 'VTSP'].includes(airport)) {
    // VTBD/VTBS: the leader's STABLE reference rides along so every client shows the
    // same live +/- drift; predictedIawpAt itself stays live.
    const etaFfReferenceAt = cleanIso(item?.etaFfReferenceAt);
    return etaFfReferenceAt ? { id, predictedIawpAt, etaFfReferenceAt } : { id, predictedIawpAt };
  }
  const r = item.regional;
  const seconds = Number(r?.nominalStarSeconds);
  const modelKey = cleanText(r?.modelKey, 300), callsign = cleanText(r?.callsign, 20).toUpperCase();
  const runway = cleanText(r?.runway, 3);
  if (!modelKey || !callsign || !Number.isFinite(seconds) || seconds <= 0 || seconds > 14400
      || !(airport === 'VTCC' ? ['18', '36'] : ['09', '27']).includes(runway)
      || !['UNSTABLE', 'STABLE', 'SUPERSTABLE'].includes(r?.stage)) return null;
  const old = previous?.id === id && previous.regional?.modelKey === modelKey ? previous : null;
  const locked = old && old.regional.stage !== 'UNSTABLE';
  const anchor = locked ? old.predictedIawpAt : predictedIawpAt;
  const nominal = locked ? old.regional.nominalStarSeconds : seconds;
  const past = r.etaFfPassed === true || Boolean(locked && old.regional.etaFfPassed);
  const stage = past || r.stage === 'SUPERSTABLE' || old?.regional.stage === 'SUPERSTABLE'
    ? 'SUPERSTABLE' : locked ? 'STABLE' : r.stage;
  return { id, predictedIawpAt: anchor, regional: {
    modelKey, callsign, runway, nominalStarSeconds: nominal, etaFfPassed: past, stage,
    estimatedLandingAt: new Date(Date.parse(anchor) + nominal * 1000).toISOString(),
  } };
}

export class AmanRealtimeRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  sockets() {
    return this.ctx.getWebSockets().filter(socket => {
      const meta = socketMeta(socket);
      if (meta.expiresAt > Date.now() && !meta.revoked) return true;
      try { socket.close(4001, 'Session expired'); } catch { /* already closed */ }
      return false;
    });
  }

  async alarm() {
    const sockets = this.sockets();
    this.announceRoles();
    const revoked = await this.ctx.storage.list({ prefix: 'revoked:' });
    await Promise.all([...revoked].filter(([, expires]) => expires <= Date.now()).map(([key]) => this.ctx.storage.delete(key)));
    const deadlines = [...sockets.map(socket => socketMeta(socket).expiresAt), ...[...revoked.values()].filter(time => time > Date.now())];
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }

  async scheduleExpiry(expiresAt) {
    const current = await this.ctx.storage.getAlarm();
    if (!current || expiresAt < current) await this.ctx.storage.setAlarm(expiresAt);
  }

  async publishCommitted(payload) {
    const flight = payload.type === 'flight_commit';
    const state = flight ? payload.flightState : payload.sequenceOrder;
    const identity = cleanText(flight ? state?.callsign : state?.runway, 20).toUpperCase();
    if (!identity || !cleanAirport(state?.airport) || !commitRevision(state?.revision)) return;
    // New namespace excludes unverified data cached by older worker versions.
    const key = `${flight ? 'flight' : 'sequence'}:${identity}`;
    const current = await this.ctx.storage.get(key);
    if (!incomingCommitIsNewer(state, current)) return;
    await this.ctx.storage.put(key, state);
    if (flight && state.target_mode === 'MANUAL' && ['VTCC', 'VTSP'].includes(state.airport)) {
      const snapshot = await this.ctx.storage.get('autoSnapshot');
      if (snapshot?.arrivals?.some(item => item.regional?.callsign === identity && item.regional.stage === 'UNSTABLE')) {
        snapshot.arrivals = snapshot.arrivals.map(item => item.regional?.callsign === identity
          ? { ...item, regional: { ...item.regional, stage: item.regional.stage === 'SUPERSTABLE' ? 'SUPERSTABLE' : 'STABLE' } } : item);
        snapshot.revision = Number(snapshot.revision || 0) + 1;
        snapshot.updatedAt = new Date().toISOString();
        await this.ctx.storage.put('autoSnapshot', snapshot);
        this.broadcast({ type: 'auto_snapshot', airport: state.airport, ...snapshot });
      }
    }
    let previewId = '';
    if (flight && payload.snapshotOnly !== true) {
      const pending = await this.ctx.storage.get(this.pendingReleaseKey(identity));
      // A prior drag's DB round-trip can finish during a newer preview/release.
      // Keep the newer visible release until its own authoritative commit lands.
      const matchesRelease = pending && cleanIso(pending.targetAt) === cleanIso(state.manual_tldt)
        && (!state.manual_runway || pending.runway === state.manual_runway);
      if (pending && state.target_mode !== 'AUTO' && !matchesRelease) return;
      if (state.target_mode === 'AUTO' || matchesRelease) {
        previewId = pending?.previewId || '';
        await this.ctx.storage.delete(this.pendingReleaseKey(identity));
        for (const socket of this.sockets()) {
          const meta = socketMeta(socket);
          if (meta.dragCallsign === identity && meta.previewId === previewId) await this.releaseDragLock(socket, meta, previewId);
        }
      }
    }
    this.broadcast({ type: payload.type, airport: state.airport, previewId,
      ...(payload.snapshotOnly === true ? { preservePreview: true } : {}),
      [flight ? 'flightState' : 'sequenceOrder']: state });
  }

  leaderId(excludeClientId = '') {
    return this.sockets()
      .map((socket) => socketMeta(socket))
      .filter((meta) => meta.clientId && meta.clientId !== excludeClientId)
      .sort((left, right) => Number(left.joinedAt) - Number(right.joinedAt))[0]?.clientId || '';
  }

  send(socket, body) {
    try { socket.send(JSON.stringify(body)); } catch { /* disconnected */ }
  }

  broadcast(body, exceptClientId = '') {
    const encoded = JSON.stringify(body);
    for (const socket of this.sockets()) {
      if (exceptClientId && socketMeta(socket).clientId === exceptClientId) continue;
      try { socket.send(encoded); } catch { /* disconnected */ }
    }
  }

  announceRoles(excludeClientId = '') {
    const leaderId = this.leaderId(excludeClientId);
    for (const socket of this.sockets()) {
      const meta = socketMeta(socket);
      if (meta.clientId === excludeClientId) continue;
      this.send(socket, { type: 'role', leader: meta.clientId === leaderId });
    }
  }

  lockKey(callsign) {
    return `lock:${callsign}`;
  }

  pendingReleaseKey(callsign) {
    return `pending:${callsign}`;
  }

  async activeDragLocks() {
    const now = Date.now();
    const stored = await this.ctx.storage.list({ prefix: 'lock:' });
    const active = [];
    for (const [key, lock] of stored) {
      if (Number(lock?.expiresAt) > now) {
        active.push({
          callsign: lock.callsign,
          previewId: lock.previewId,
          actor: lock.actor,
          expiresAt: lock.expiresAt,
        });
      }
      else await this.ctx.storage.delete(key);
    }
    return active;
  }

  async activePendingReleases() {
    const now = Date.now();
    const stored = await this.ctx.storage.list({ prefix: 'pending:' });
    const active = [];
    for (const [key, release] of stored) {
      const acceptedAt = new Date(String(release?.acceptedAt || '')).getTime();
      if (Number.isFinite(acceptedAt) && acceptedAt + PENDING_RELEASE_TTL_MS > now) active.push(release);
      else await this.ctx.storage.delete(key);
    }
    return active;
  }

  async acquireDragLock(socket, meta, callsign, previewId) {
    const key = this.lockKey(callsign);
    const now = Date.now();
    if (
      meta.dragCallsign === callsign
      && meta.previewId === previewId
      && Number(meta.dragLockExpiresAt) > now + DRAG_LOCK_RENEW_WINDOW_MS
    ) {
      return {
        callsign,
        previewId,
        clientId: meta.clientId,
        actor: { vid: meta.vid, name: meta.name },
        expiresAt: Number(meta.dragLockExpiresAt),
      };
    }
    const existing = await this.ctx.storage.get(key);
    if (existing && Number(existing.expiresAt) > now && existing.clientId !== meta.clientId) {
      this.send(socket, {
        type: 'drag_denied',
        airport: meta.airport,
        callsign,
        previewId,
        actor: existing.actor,
        expiresAt: existing.expiresAt,
      });
      return null;
    }
    const alreadyOwned = existing?.clientId === meta.clientId && existing?.previewId === previewId;

    const lock = {
      callsign,
      previewId,
      clientId: meta.clientId,
      actor: { vid: meta.vid, name: meta.name },
      expiresAt: now + DRAG_LOCK_TTL_MS,
    };
    await this.ctx.storage.put(key, lock);
    meta.previewId = previewId;
    meta.dragCallsign = callsign;
    meta.dragLockExpiresAt = lock.expiresAt;
    socket.serializeAttachment(meta);
    if (!alreadyOwned) this.send(socket, { type: 'drag_granted', airport: meta.airport, ...lock, clientId: undefined });
    this.broadcast({ type: 'drag_lock', airport: meta.airport, ...lock, clientId: undefined }, meta.clientId);
    return lock;
  }

  async releaseDragLock(socket, meta, previewId = '') {
    const callsign = cleanText(meta.dragCallsign, 20).toUpperCase();
    if (!callsign) return;
    const key = this.lockKey(callsign);
    const lock = await this.ctx.storage.get(key);
    const ownsLock = lock?.clientId === meta.clientId && (!previewId || lock.previewId === previewId);
    if (ownsLock) {
      await this.ctx.storage.delete(key);
      this.broadcast({ type: 'drag_unlock', airport: meta.airport, callsign, previewId: lock.previewId }, meta.clientId);
    }
    if (!previewId || meta.previewId === previewId) {
      meta.previewId = '';
      meta.dragCallsign = '';
      meta.dragLockExpiresAt = 0;
      socket.serializeAttachment(meta);
    }
  }

  async discardPendingRelease(meta, previewId = '') {
    const callsign = cleanText(meta.dragCallsign, 20).toUpperCase();
    if (!callsign) return;
    const key = this.pendingReleaseKey(callsign);
    const pending = await this.ctx.storage.get(key);
    if (pending && (!previewId || pending.previewId === previewId)) await this.ctx.storage.delete(key);
  }

  rejectStaleCommit(socket, entity, current) {
    this.send(socket, {
      type: 'commit_rejected',
      entity,
      reason: 'STALE_REVISION',
      current: current || null,
    });
  }

  async fetch(request) {
    if (request.method === 'POST' && new URL(request.url).pathname === '/authority') {
      const payload = await request.json();
      if (payload.type === 'flight_commit' || payload.type === 'sequence_commit') {
        await this.publishCommitted(payload);
      } else if (payload.type === 'revoke_session' || payload.type === 'renew_session') {
        if (!payload.sessionId || !Number.isFinite(payload.expiresAt)) return new Response('Invalid session', { status: 400 });
        if (payload.type === 'revoke_session') {
          await this.ctx.storage.put(`revoked:${payload.sessionId}`, Date.now() + 86400000);
          await this.scheduleExpiry(Date.now() + 86400000);
        } else if (await this.ctx.storage.get(`revoked:${payload.sessionId}`)) {
          return new Response('Session revoked', { status: 401 });
        }
        for (const socket of this.ctx.getWebSockets()) {
          const meta = socketMeta(socket);
          if (meta.sessionId !== payload.sessionId) continue;
          socket.serializeAttachment({ ...meta, expiresAt: payload.expiresAt, revoked: payload.type === 'revoke_session' });
        }
        this.sockets();
        this.announceRoles();
        if (payload.expiresAt > Date.now()) await this.scheduleExpiry(payload.expiresAt);
      } else return new Response('Unsupported command', { status: 400 });
      return new Response(null, { status: 204 });
    }
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 });
    }

    const url = new URL(request.url);
    const airport = cleanAirport(url.searchParams.get('airport'));
    const serviceDate = cleanText(url.searchParams.get('serviceDate'), 10);
    const vid = cleanText(request.headers.get('X-AMAN-VID'), 32);
    if (!airport || !/^\d{4}-\d{2}-\d{2}$/.test(serviceDate) || !vid) {
      return new Response('Invalid authenticated AMAN room request', { status: 400 });
    }

    const sessionId = cleanText(request.headers.get('X-AMAN-Session'), 180);
    const expiresAt = Number(request.headers.get('X-AMAN-Expires'));
    if (!sessionId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()
      || await this.ctx.storage.get(`revoked:${sessionId}`)) return new Response('Session expired', { status: 401 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const meta = {
      clientId: crypto.randomUUID(),
      vid,
      name: cleanText(request.headers.get('X-AMAN-Name'), 120) || vid,
      airport,
      serviceDate,
      joinedAt: Date.now(),
      sessionId,
      expiresAt,
      previewId: '',
    };
    server.serializeAttachment(meta);
    this.ctx.acceptWebSocket(server);
    await this.scheduleExpiry(expiresAt);

    const [autoSnapshot, committedFlights, sequenceOrders, pendingReleases, dragLocks] = await Promise.all([
      this.ctx.storage.get('autoSnapshot'),
      this.ctx.storage.list({ prefix: 'flight:' }),
      this.ctx.storage.list({ prefix: 'sequence:' }),
      this.activePendingReleases(),
      this.activeDragLocks(),
    ]);
    this.send(server, {
      type: 'room_snapshot',
      airport,
      serviceDate,
      autoSnapshot: autoSnapshot || null,
      flightStates: [...committedFlights.values()],
      sequenceOrders: [...sequenceOrders.values()],
      pendingReleases,
      dragLocks,
    });
    queueMicrotask(() => this.announceRoles());
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_BYTES) return;
    let payload;
    try { payload = JSON.parse(message); } catch { return; }
    const meta = socketMeta(socket);
    if (!meta.clientId || !(meta.expiresAt > Date.now()) || meta.revoked) {
      try { socket.close(4001, 'Session expired'); } catch { /* already closed */ }
      return;
    }
    if (payload?.type === 'flight_commit' || payload?.type === 'sequence_commit') {
      // Browsers may preview a drag, but only the authenticated API publishes a commit.
      return;
    }

    if (payload?.type === 'auto_snapshot') {
      if (meta.clientId !== this.leaderId() || !Array.isArray(payload.arrivals)) return;
      const previous = await this.ctx.storage.get('autoSnapshot');
      const previousById = new Map((previous?.arrivals || []).map(item => [item.id, item]));
      const arrivals = payload.arrivals.slice(0, MAX_AUTO_ROWS)
        .map(item => canonicalAutoArrival(item, previousById.get(item?.id), meta.airport)).filter(Boolean);
      const snapshot = {
        revision: Number(previous?.revision || 0) + 1,
        updatedAt: new Date().toISOString(),
        arrivals,
      };
      await this.ctx.storage.put('autoSnapshot', snapshot);
      this.broadcast({ type: 'auto_snapshot', airport: meta.airport, ...snapshot });
      return;
    }

    if (payload?.type === 'drag_begin') {
      const callsign = cleanText(payload.callsign, 20).toUpperCase();
      const previewId = cleanText(payload.previewId, 80) || crypto.randomUUID();
      if (!callsign) return;
      if (meta.dragCallsign && meta.dragCallsign !== callsign) await this.releaseDragLock(socket, meta);
      await this.acquireDragLock(socket, meta, callsign, previewId);
      return;
    }

    if (payload?.type === 'drag_preview' && Array.isArray(payload.rows)) {
      const previewId = cleanText(payload.previewId, 80) || crypto.randomUUID();
      const callsign = cleanText(payload.callsign, 20).toUpperCase();
      if (!callsign) return;
      const lock = await this.acquireDragLock(socket, meta, callsign, previewId);
      if (!lock) return;
      const rows = payload.rows.slice(0, MAX_PREVIEW_ROWS).map((item) => ({
        callsign: cleanText(item?.callsign, 20).toUpperCase(),
        targetAt: cleanIso(item?.targetAt),
        runway: cleanText(item?.runway, 12).toUpperCase(),
      })).filter((item) => item.callsign && item.targetAt);
      this.broadcast({
        type: 'drag_preview', airport: meta.airport, previewId, rows,
        callsign, actor: lock.actor, expiresAt: lock.expiresAt,
      }, meta.clientId);
      return;
    }

    if (payload?.type === 'drag_cancel') {
      const previewId = cleanText(payload.previewId, 80) || meta.previewId;
      await this.discardPendingRelease(meta, previewId);
      await this.releaseDragLock(socket, meta, previewId);
      if (previewId) this.broadcast({ type: 'drag_cancel', airport: meta.airport, previewId }, meta.clientId);
      return;
    }

    if (payload?.type === 'drag_release') {
      const previewId = cleanText(payload.previewId, 80);
      const callsign = cleanText(payload.callsign, 20).toUpperCase();
      const targetAt = cleanIso(payload.targetAt);
      const runway = cleanText(payload.runway, 12).toUpperCase();
      if (!previewId || !callsign || !targetAt || !runway) return;
      const lock = await this.ctx.storage.get(this.lockKey(callsign));
      if (lock?.clientId !== meta.clientId || lock?.previewId !== previewId) return;
      const release = {
        type: 'drag_release', airport: meta.airport, callsign, previewId, targetAt, runway,
        acceptedAt: new Date().toISOString(),
      };
      // A release is the live room authority immediately. Persist this small
      // pending record once so reconnecting controllers do not wait for the
      // Supabase round-trip to see the accepted position.
      await this.ctx.storage.put(this.pendingReleaseKey(callsign), release);
      this.broadcast(release, meta.clientId);
      return;
    }

  }

  async webSocketClose(socket, code, reason) {
    const meta = socketMeta(socket);
    const previewId = meta.previewId;
    await this.discardPendingRelease(meta, previewId);
    await this.releaseDragLock(socket, meta);
    if (previewId) {
      this.broadcast({ type: 'drag_cancel', airport: meta.airport, previewId }, meta.clientId);
    }
    try { socket.close(code, reason); } catch { /* already closed */ }
    queueMicrotask(() => this.announceRoles(meta.clientId));
  }

  async webSocketError(socket) {
    const meta = socketMeta(socket);
    const previewId = meta.previewId;
    await this.discardPendingRelease(meta, previewId);
    await this.releaseDragLock(socket, meta);
    if (previewId) {
      this.broadcast({ type: 'drag_cancel', airport: meta.airport, previewId }, meta.clientId);
    }
    queueMicrotask(() => this.announceRoles(meta.clientId));
  }
}

export default {
  fetch() {
    return new Response('AMAN realtime Durable Object worker', { status: 404 });
  },
};
