import type { AircraftPerformanceProfile, IvaoArrivalTrafficFlight } from './api'
import { standardTaxiOutMinutes } from './standardTaxiTime'
import {
  estimateIawpArrival as estimateIawpArrivalLegacy,
  secondsOfDayToNearestUtc,
  type ArrivalEtaEstimate,
  type ArrivalEtaSource,
  type Coordinates,
  type RouteGeometry,
  type RoutePoint,
  type RouteSegment,
} from './arrivalEtaLegacy'

export type {
  ArrivalEtaEstimate,
  ArrivalEtaSource,
  Coordinates,
  RouteGeometry,
  RoutePoint,
  RouteSegment,
}
export { secondsOfDayToNearestUtc }

type EtaStageState = {
  phase: 'GROUND' | 'AIRBORNE'
  displayedMs: number | null
  offBlockMs: number | null
  groundMovementSamples: number
  groundMovementStartedMs: number | null
  lastGroundMovementTrackMs: number | null
  dynamicAirborneLatched: boolean
  stableEtaMs: number | null
  iawpCrossingMs: number | null
  iawpFix: string | null
  provisionalTakeoffMs: number | null
  stableTakeoffConfirmed: boolean
  touchedAtMs: number
}

const stageStateByFlight = new Map<string, EtaStageState>()
const MAX_STAGE_STATE_KEYS = 1000
const STAGE_STORAGE_PREFIX = 'aman-eta-stage-v1:'
const STAGE_STORAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const AIRBORNE_DYNAMIC_FL300_FT = 30_000
const AIRBORNE_CRUISE_CAPTURE_TOLERANCE_FT = 1_000
const AIRBORNE_DYNAMIC_DEADBAND_MS = 30_000
const STABLE_ETA_LOCK_WINDOW_MS = 15 * 60_000
// Live ETA-FF within this distance of the STABLE reference keeps the reference so the
// timeline does not jitter on small groundspeed noise.
export const ETA_FF_DRIFT_DEADBAND_MS = 30_000

function withinDriftDeadband(liveMs: number, referenceMs: number | null) {
  return referenceMs != null && Math.abs(liveMs - referenceMs) < ETA_FF_DRIFT_DEADBAND_MS
}
const PUSHBACK_CONFIRM_GS_KT = 2
const PUSHBACK_IMMEDIATE_GS_KT = 7
const PUSHBACK_CONFIRM_SAMPLES = 2

export function resetArrivalEtaStageState() {
  stageStateByFlight.clear()
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function safeTime(value: string | null | undefined) {
  if (!value) return null
  const millis = new Date(value).getTime()
  return Number.isFinite(millis) ? millis : null
}

function flightStateKey(flight: IvaoArrivalTrafficFlight) {
  return String(flight.sessionId || `${flight.callsign}:${flight.departure || ''}:${flight.arrival || ''}`).trim().toUpperCase()
}

function storageKey(key: string) {
  return `${STAGE_STORAGE_PREFIX}${key}`
}

function loadPersistedStageState(key: string, nowMs: number): EtaStageState | null {
  try {
    const raw = window.localStorage.getItem(storageKey(key))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<EtaStageState>
    if ((parsed.phase !== 'GROUND' && parsed.phase !== 'AIRBORNE') || !finite(parsed.touchedAtMs)) return null
    if (nowMs - parsed.touchedAtMs > STAGE_STORAGE_MAX_AGE_MS) {
      window.localStorage.removeItem(storageKey(key))
      return null
    }
    return {
      phase: parsed.phase,
      displayedMs: finite(parsed.displayedMs) ? parsed.displayedMs : null,
      offBlockMs: finite(parsed.offBlockMs) ? parsed.offBlockMs : null,
      groundMovementSamples: finite(parsed.groundMovementSamples) ? Math.max(0, parsed.groundMovementSamples) : 0,
      groundMovementStartedMs: finite(parsed.groundMovementStartedMs) ? parsed.groundMovementStartedMs : null,
      lastGroundMovementTrackMs: finite(parsed.lastGroundMovementTrackMs) ? parsed.lastGroundMovementTrackMs : null,
      dynamicAirborneLatched: parsed.dynamicAirborneLatched === true,
      stableEtaMs: finite(parsed.stableEtaMs) ? parsed.stableEtaMs : null,
      iawpCrossingMs: finite(parsed.iawpCrossingMs) ? parsed.iawpCrossingMs : null,
      iawpFix: typeof parsed.iawpFix === 'string' ? parsed.iawpFix : null,
      provisionalTakeoffMs: finite(parsed.provisionalTakeoffMs) ? parsed.provisionalTakeoffMs : null,
      stableTakeoffConfirmed: parsed.stableTakeoffConfirmed === true,
      touchedAtMs: parsed.touchedAtMs,
    }
  } catch {
    return null
  }
}

function persistStageState(key: string, state: EtaStageState) {
  try {
    window.localStorage.setItem(storageKey(key), JSON.stringify(state))
  } catch {
    // Persistence is a stability aid only. The in-memory stage model still works.
  }
}

function trimStageState() {
  while (stageStateByFlight.size > MAX_STAGE_STATE_KEYS) {
    const first = stageStateByFlight.keys().next().value
    if (first == null) break
    stageStateByFlight.delete(first)
  }
}

function isAirborne(flight: IvaoArrivalTrafficFlight) {
  if (flight.onGround === false) return true
  const state = String(flight.state || '').trim().toLowerCase()
  return state === 'initial climb' || state === 'en route' || state === 'approach'
}

function isDeparting(flight: IvaoArrivalTrafficFlight) {
  return String(flight.state || '').trim().toLowerCase() === 'departing'
}

function detectGroundMovementDeparture(
  flight: IvaoArrivalTrafficFlight,
  state: EtaStageState,
  nowMs: number,
) {
  const groundSpeedKt = finite(flight.groundSpeed) ? Math.max(0, flight.groundSpeed) : null
  const trackMs = safeTime(flight.trackTimestamp) ?? nowMs
  const isNewTrack = state.lastGroundMovementTrackMs !== trackMs

  if (groundSpeedKt == null || groundSpeedKt < PUSHBACK_CONFIRM_GS_KT) {
    if (isNewTrack) {
      state.groundMovementSamples = 0
      state.groundMovementStartedMs = null
      state.lastGroundMovementTrackMs = trackMs
    }
    return false
  }

  if (isNewTrack) {
    if (state.groundMovementSamples === 0) state.groundMovementStartedMs = trackMs
    state.groundMovementSamples += 1
    state.lastGroundMovementTrackMs = trackMs
  }

  return groundSpeedKt >= PUSHBACK_IMMEDIATE_GS_KT
    || state.groundMovementSamples >= PUSHBACK_CONFIRM_SAMPLES
}

function dynamicAirborneTriggerFt(flight: IvaoArrivalTrafficFlight) {
  const filedCruiseFt = finite(flight.filedCruiseAltitudeFt) && flight.filedCruiseAltitudeFt > 0
    ? flight.filedCruiseAltitudeFt
    : null
  if (filedCruiseFt == null) return AIRBORNE_DYNAMIC_FL300_FT
  return Math.min(
    AIRBORNE_DYNAMIC_FL300_FT,
    Math.max(0, filedCruiseFt - AIRBORNE_CRUISE_CAPTURE_TOLERANCE_FT),
  )
}

function estimateFromTakeoff(
  flight: IvaoArrivalTrafficFlight,
  nominalStarSeconds: number,
  referenceIso: string,
) {
  if (!finite(flight.filedEetSeconds) || flight.filedEetSeconds <= 0) return null

  const actualIso = flight.actualDepartureTimeSeconds != null
    ? secondsOfDayToNearestUtc(flight.actualDepartureTimeSeconds, referenceIso)
    : null
  const takeoffMs = safeTime(actualIso) ?? safeTime(flight.trackedTakeoffAt)
  if (takeoffMs == null) return null

  return takeoffMs + Math.max(0, flight.filedEetSeconds - nominalStarSeconds) * 1000
}

function groundStageEstimate(
  flight: IvaoArrivalTrafficFlight,
  nominalStarSeconds: number,
  fetchedAt: string,
  state: EtaStageState,
): ArrivalEtaEstimate | null {
  if (!finite(flight.filedEetSeconds) || flight.filedEetSeconds <= 0) return null

  const sttMinutes = standardTaxiOutMinutes(flight.departure)
  if (sttMinutes == null) return null

  const nowMs = safeTime(fetchedAt) ?? Date.now()
  const referenceIso = flight.connectedAt || fetchedAt
  const filedEobtIso = flight.filedDepartureTimeSeconds != null
    ? secondsOfDayToNearestUtc(flight.filedDepartureTimeSeconds, referenceIso)
    : null
  const filedEobtMs = safeTime(filedEobtIso)
  const taxiMs = sttMinutes * 60_000

  let etotMs: number
  let stageLabel: string
  const ivaoDeparting = isDeparting(flight)
  const movementDeparting = !ivaoDeparting && detectGroundMovementDeparture(flight, state, nowMs)
  const currentlyDeparting = ivaoDeparting || movementDeparting
  const departingLatched = currentlyDeparting || state.offBlockMs != null

  if (departingLatched) {
    if (state.offBlockMs == null) {
      state.offBlockMs = movementDeparting
        ? state.groundMovementStartedMs ?? safeTime(flight.trackTimestamp) ?? nowMs
        : safeTime(flight.trackTimestamp) ?? nowMs
    }
    const plannedEtotMs = state.offBlockMs + taxiMs
    // Once IVAO has reported Departing for this flight, offBlockMs becomes a one-way
    // ground-stage latch. A later temporary Boarding label must not return the ETA model
    // to EOBT/NOW; keep using the original observed AOBT until the flight becomes airborne.
    // Once the standard taxi time has expired and the aircraft is still on the ground,
    // keep ETOT current so real taxi delay propagates into ELDT/ETO instead of freezing.
    etotMs = Math.max(plannedEtotMs, nowMs)
    const departingSource = movementDeparting ? ' MOTION' : ivaoDeparting ? ' IVAO' : ' LATCHED'
    stageLabel = `DEPARTING${departingSource} AOBT+STT ${sttMinutes}MIN${nowMs > plannedEtotMs ? ' · TAXI OVERRUN→NOW' : ''}`
  } else {
    // Boarding: if filed EOBT is already overdue, NOW is the best current off-block
    // estimate. This avoids carrying an already-expired EOBT through the entire model.
    const estimatedOffBlockMs = Math.max(filedEobtMs ?? nowMs, nowMs)
    etotMs = estimatedOffBlockMs + taxiMs
    stageLabel = `BOARDING ${filedEobtMs != null && filedEobtMs >= nowMs ? 'EOBT' : 'NOW'}+STT ${sttMinutes}MIN`
  }

  const etoMs = etotMs + Math.max(0, flight.filedEetSeconds - nominalStarSeconds) * 1000
  state.phase = 'GROUND'
  state.displayedMs = etoMs
  state.stableEtaMs = null
  state.iawpCrossingMs = null
  state.iawpFix = null
  state.touchedAtMs = nowMs

  return {
    source: 'FILED_EOBT_EET',
    predictedIawpAt: new Date(etoMs).toISOString(),
    confidence: departingLatched ? 'MEDIUM' : 'LOW',
    remainingNm: null,
    offRouteNm: null,
    groundSpeedKt: null,
    pastCrossing: false,
    reason: `ETA STAGE ${stageLabel} · EET ${(flight.filedEetSeconds / 60).toFixed(1)}MIN · STAR ${(nominalStarSeconds / 60).toFixed(1)}MIN`,
    modelPhase: 'FALLBACK',
  }
}

/**
 * Stage-based ETA-FF display model.
 *
 * Ground:
 *   BOARDING  -> max(EOBT, NOW) + STT + EET - STAR
 *   DEPARTING -> AOBT(first observed IVAO Departing) + STT + EET - STAR;
 *                once entered, DEPARTING is latched and cannot return to BOARDING;
 *                if still ground after that ETOT, NOW becomes ETOT so taxi delay propagates.
 *
 * Airborne:
 *   ATOT + EET - STAR establishes the stage baseline. The legacy LIVE model continues
 *   calculating every refresh. Before the aircraft reaches FL300 or its filed cruise
 *   altitude (with capture tolerance), the displayed ETA-FF retains monotonic-earlier
 *   takeoff protection. Crossing that trigger latches dynamic mode for the rest of the
 *   flight, allowing LIVE ETA to move earlier or later through climb, cruise and descent.
 */
export function estimateIawpArrival(
  flight: IvaoArrivalTrafficFlight,
  geometry: RouteGeometry | null,
  refFix: string,
  nominalStarSeconds: number,
  fetchedAt: string,
  performance: AircraftPerformanceProfile | null = null,
): ArrivalEtaEstimate {
  const key = flightStateKey(flight)
  const nowMs = safeTime(fetchedAt) ?? Date.now()
  const existing = stageStateByFlight.get(key)
    ?? loadPersistedStageState(key, nowMs)
    ?? {
      phase: 'GROUND' as const,
      displayedMs: null,
      offBlockMs: null,
      groundMovementSamples: 0,
      groundMovementStartedMs: null,
      lastGroundMovementTrackMs: null,
      dynamicAirborneLatched: false,
      stableEtaMs: null,
      iawpCrossingMs: null,
      iawpFix: null,
      provisionalTakeoffMs: null,
      stableTakeoffConfirmed: false,
      touchedAtMs: nowMs,
    }
  existing.touchedAtMs = nowMs
  stageStateByFlight.set(key, existing)
  trimStageState()

  if (!isAirborne(flight)) {
    const ground = groundStageEstimate(flight, nominalStarSeconds, fetchedAt, existing)
    persistStageState(key, existing)
    if (ground) return ground
    return estimateIawpArrivalLegacy(flight, geometry, refFix, nominalStarSeconds, fetchedAt, performance)
  }

  let legacy = estimateIawpArrivalLegacy(flight, geometry, refFix, nominalStarSeconds, fetchedAt, performance)
  const referenceIso = flight.connectedAt || fetchedAt
  const takeoffBaselineMs = estimateFromTakeoff(flight, nominalStarSeconds, referenceIso)
  if (takeoffBaselineMs != null) {
    // Replace the temporary first-track/ETOT baseline as soon as IVAO exposes
    // Actual Departure. Otherwise the pre-cruise monotonic guard can preserve an
    // optimistic provisional ETA even though the real takeoff occurred later.
    if (existing.provisionalTakeoffMs != null) existing.displayedMs = null
    existing.provisionalTakeoffMs = null
  } else {
    // IVAO can mark the aircraft airborne before its detailed flight plan exposes
    // Actual Departure. Never fall back to raw EOBT at this point: retain the
    // departing ETOT when this browser observed pushback, otherwise use the first
    // airborne track as a conservative temporary takeoff time.
    if (existing.provisionalTakeoffMs == null) {
      const observedAirborneMs = safeTime(flight.trackTimestamp) ?? nowMs
      const taxiMinutes = standardTaxiOutMinutes(flight.departure)
      const departingEtotMs = existing.offBlockMs != null && taxiMinutes != null
        ? existing.offBlockMs + taxiMinutes * 60_000
        : null
      existing.provisionalTakeoffMs = departingEtotMs == null
        ? observedAirborneMs
        : Math.min(observedAirborneMs, departingEtotMs)
    }
    if (legacy.source === 'FILED_EOBT_EET'
      && existing.provisionalTakeoffMs != null
      && finite(flight.filedEetSeconds)
      && flight.filedEetSeconds > 0) {
      const provisionalIawpMs = existing.provisionalTakeoffMs
        + Math.max(0, flight.filedEetSeconds - nominalStarSeconds) * 1000
      legacy = {
        ...legacy,
        source: 'TRACKED_TAKEOFF_EET',
        predictedIawpAt: new Date(provisionalIawpMs).toISOString(),
        reason: `ETA STAGE AIRBORNE · ACTUAL TAKEOFF PENDING · TEMP TRACK ${new Date(existing.provisionalTakeoffMs).toISOString()}`,
      }
    }
  }
  const legacyMs = safeTime(legacy.predictedIawpAt)
  const normalizedRefFix = refFix.trim().toUpperCase()

  // Versions before the takeoff guard could freeze an EOBT-based estimate while
  // Actual Departure was still missing. Once real takeoff evidence arrives,
  // release that stale time lock and recompute from the current stage.
  if (takeoffBaselineMs != null
    && existing.stableEtaMs != null
    && existing.iawpCrossingMs == null
    && !existing.stableTakeoffConfirmed) {
    existing.stableEtaMs = null
    existing.iawpFix = null
  }

  // ETA-FF stops being an estimate once the aircraft has crossed the feeder fix.
  // The legacy route model can back-estimate that crossing on every refresh, but
  // changing groundspeed after the fix would otherwise keep rewriting history.
  if (existing.iawpFix && existing.iawpFix !== normalizedRefFix) {
    existing.stableEtaMs = null
    existing.iawpCrossingMs = null
    existing.iawpFix = null
  }
  // The STABLE lock is a reference only. ETA-FF keeps following the aircraft (DCT,
  // speed control, holding) so the timeline moves even when no controller drags it;
  // etaFfReferenceAt carries the locked value for the +/- drift label.
  const stableReferenceMs = () => existing.stableEtaMs != null && existing.iawpFix === normalizedRefFix
    ? existing.stableEtaMs
    : null
  if (legacy.pastCrossing && legacyMs != null && existing.iawpCrossingMs == null) {
    existing.iawpCrossingMs = legacyMs
    if (stableReferenceMs() == null) existing.stableEtaMs = legacyMs
    existing.iawpFix = normalizedRefFix
    existing.stableTakeoffConfirmed = true
  }
  if (existing.iawpCrossingMs != null && existing.iawpFix === normalizedRefFix) {
    existing.phase = 'AIRBORNE'
    existing.offBlockMs = null
    existing.displayedMs = existing.iawpCrossingMs
    persistStageState(key, existing)
    const referenceMs = stableReferenceMs()
    const predictedMs = withinDriftDeadband(existing.iawpCrossingMs, referenceMs) ? referenceMs! : existing.iawpCrossingMs
    return {
      ...legacy,
      predictedIawpAt: new Date(predictedMs).toISOString(),
      etaFfReferenceAt: referenceMs == null ? null : new Date(referenceMs).toISOString(),
      pastCrossing: true,
      remainingNm: 0,
      reason: `${legacy.reason || 'IAWP PASSED'} · IAWP CROSSING LATCHED${referenceMs != null ? ' · STABLE ETA LOCKED' : ''}`,
    }
  }
  const triggerFt = dynamicAirborneTriggerFt(flight)
  const altitudeFt = finite(flight.altitude) && flight.altitude >= 0 ? flight.altitude : null
  const wasDynamic = existing.dynamicAirborneLatched
  // A controller/browser can join after the aircraft has already left cruise and
  // descended below the altitude trigger. In that case it never observed the
  // FL300/cruise crossing, so an altitude-only latch leaves different clients in
  // different ETA stages for the same live flight. Descent is conclusive evidence
  // that the flight has reached the post-climb dynamic phase; latch it immediately
  // so late-joining clients accept the same bidirectional LIVE ETA.
  const descentStageObserved = legacy.modelPhase === 'DESCENT'
  if (!wasDynamic && ((altitudeFt != null && altitudeFt >= triggerFt) || descentStageObserved)) {
    existing.dynamicAirborneLatched = true
  }
  const dynamicJustLatched = !wasDynamic && existing.dynamicAirborneLatched

  // The airborne stage starts fresh from actual takeoff information. If LIVE already
  // predicts an earlier ETO at the first airborne observation, accept that immediately.
  const candidates = [takeoffBaselineMs, legacyMs].filter((value): value is number => value != null)
  const candidateMs = candidates.length ? Math.min(...candidates) : null
  let dynamicDeadbandHeld = false

  if (existing.phase !== 'AIRBORNE') {
    existing.phase = 'AIRBORNE'
    existing.offBlockMs = null
    existing.displayedMs = existing.dynamicAirborneLatched && legacyMs != null
      ? legacyMs
      : candidateMs
  } else if (existing.dynamicAirborneLatched) {
    if (legacyMs != null) {
      const differenceMs = existing.displayedMs == null
        ? Number.POSITIVE_INFINITY
        : Math.abs(legacyMs - existing.displayedMs)
      if (dynamicJustLatched || differenceMs >= AIRBORNE_DYNAMIC_DEADBAND_MS) {
        existing.displayedMs = legacyMs
      } else {
        dynamicDeadbandHeld = true
      }
    } else if (existing.displayedMs == null) {
      existing.displayedMs = takeoffBaselineMs
    }
  } else if (candidateMs != null) {
    existing.displayedMs = existing.displayedMs == null
      ? candidateMs
      : Math.min(existing.displayedMs, candidateMs)
  }

  // Capture the reference once. Without ATOT, only a live route estimate after the
  // dynamic latch is trustworthy enough; an EOBT/first-track guess is not.
  if (stableReferenceMs() == null
    && (takeoffBaselineMs != null || existing.dynamicAirborneLatched)
    && existing.displayedMs != null
    && existing.displayedMs - nowMs <= STABLE_ETA_LOCK_WINDOW_MS) {
    existing.stableEtaMs = existing.displayedMs
    existing.iawpFix = normalizedRefFix
    existing.stableTakeoffConfirmed = true
  }
  persistStageState(key, existing)

  if (existing.displayedMs == null) return legacy

  const referenceMs = stableReferenceMs()
  const displayedIso = new Date(withinDriftDeadband(existing.displayedMs, referenceMs)
    ? referenceMs!
    : existing.displayedMs).toISOString()
  const heldLaterLive = legacyMs != null && legacyMs > existing.displayedMs
  const acceptedEarlier = legacyMs != null && legacyMs <= existing.displayedMs
  const baselineLabel = takeoffBaselineMs != null ? new Date(takeoffBaselineMs).toISOString() : 'NA'
  const altitudeLabel = altitudeFt == null ? 'NA' : `${Math.round(altitudeFt)}FT`
  const etaStageLabel = existing.dynamicAirborneLatched
    ? `AIRBORNE DYNAMIC LATCHED${descentStageObserved ? ' · DESCENT OBSERVED' : ''}${dynamicDeadbandHeld ? ' · DEADBAND HELD' : ' · LIVE BOTH-DIRECTIONS'} · ALT ${altitudeLabel} · TRIGGER ${Math.round(triggerFt)}FT`
    : `AIRBORNE MONOTONIC ${heldLaterLive ? 'HELD EARLIER DISPLAY' : acceptedEarlier ? 'ACCEPTED EARLIER/EQUAL LIVE' : 'TAKEOFF BASELINE'} · ALT ${altitudeLabel} · TRIGGER ${Math.round(triggerFt)}FT`
  const stableLabel = referenceMs != null ? ' · STABLE ETA LOCKED' : ''

  return {
    ...legacy,
    predictedIawpAt: displayedIso,
    etaFfReferenceAt: referenceMs == null ? null : new Date(referenceMs).toISOString(),
    reason: `${legacy.reason || 'ETA LIVE'} · ${etaStageLabel} · ATOT BASE ${baselineLabel}${stableLabel}`,
  }
}
