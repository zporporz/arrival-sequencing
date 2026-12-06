import { airportFromId } from './airports'
import {
  AMAN_WAKE_TURBULENCE_MINIMA_NM,
  classifyAmanDelay,
  nmToMinutesAtReferenceSpeed,
  type AmanDelayAction,
} from './amanConstants'
import { cachedAircraftPerformanceCategory } from './aircraftPerformanceCategory'
import type { AircraftPerformanceCategory } from './api'

export type AmanStabilityState = 'UNSTABLE' | 'STABLE' | 'SUPERSTABLE' | 'FROZEN'

export type AmanArrivalPrediction = {
  id: string
  callsign: string
  aircraftType: string | null
  wakeTurbulence: string | null
  performanceCategory?: AircraftPerformanceCategory | null
  runway: string
  refFix: string
  predictedIawpAt: string
  /** ETA-FF locked on entering STABLE; predictedIawpAt keeps following the aircraft. */
  etaFfReferenceAt?: string | null
  nominalStarSeconds: number
  processingDistanceNm?: number | null
  regional?: RegionalArrivalState
}

export type RegionalArrivalState = {
  landingTargetOnly?: boolean
  modelKey: string
  callsign: string
  runway: string
  estimatedLandingAt: string
  nominalStarSeconds: number
  etaFfPassed: boolean
  stage: 'UNSTABLE' | 'STABLE' | 'SUPERSTABLE'
}

export type AmanSequenceRow = AmanArrivalPrediction & {
  sequenceIndex: number
  naturalLandingAt: string
  tldt: string
  tto: string
  delaySeconds: number
  delayMinutes: number
  delayAction: AmanDelayAction
  autoShiftSeconds: number
}

export type AmanSequenceConfig = {
  runwaySpacingSeconds: Record<string, number>
  pairwiseSeparationSeconds?: (
    leader: AmanArrivalPrediction,
    follower: AmanArrivalPrediction,
    runwayBaseSeconds: number,
  ) => number
}

const FINAL_APPROACH_SPACING = {
  B_BEHIND_B_SECONDS: 2 * 60,
  OTHER_BEHIND_B_SECONDS: 4 * 60,
  BEHIND_A380_NM: 7,
  B_BEHIND_A_NM: 7,
  CD_BEHIND_A_NM: 12,
} as const

const DEMO_PERFORMANCE_CATEGORY_BY_TYPE: Readonly<Record<string, AircraftPerformanceCategory>> = {
  A320: 'C',
  A321: 'C',
  A388: 'D',
  AT76: 'B',
  B738: 'C',
  B763: 'D',
}

const DEMO_ORIGINAL_LANDING_OFFSET_MINUTES = [8, 8.5, 9, 9.5, 10, 11, 13, 16] as const
const DEMO_ETA_FF_OFFSET_MINUTES = [26, 20, 16, 12, 8, 4, 2, null] as const
const DEMO_FROZEN_LANDING_OFFSET_MINUTES = 3

const manualSequenceOrder = new Map<string, number>()
const controllerDelayBaselineById = new Map<string, number>()

export function clearArrivalControllerDelayBaseline(id: string) {
  controllerDelayBaselineById.delete(id)
}

export function amanSequenceOrderIdentity(airport: string, callsign: string) {
  return `${airport.trim().toUpperCase()}:${callsign.trim().toUpperCase()}`
}

function airportFromPredictionId(id: string) {
  return airportFromId(id)
}

export function amanSequenceOrderKey(arrival: Pick<AmanArrivalPrediction, 'id' | 'callsign'>) {
  return amanSequenceOrderIdentity(airportFromPredictionId(arrival.id), arrival.callsign)
}

export function setAmanManualSequenceOrderSnapshot(snapshot: Readonly<Record<string, number>>) {
  manualSequenceOrder.clear()
  for (const [key, rank] of Object.entries(snapshot)) {
    if (Number.isFinite(rank) && rank > 0) manualSequenceOrder.set(key, rank)
  }
}

function sequenceOrderRank(arrival: Pick<AmanArrivalPrediction, 'id' | 'callsign'>, fallback: number) {
  return manualSequenceOrder.get(amanSequenceOrderKey(arrival)) ?? fallback
}

const toMillis = (iso: string) => {
  const value = new Date(iso).getTime()
  if (!Number.isFinite(value)) throw new Error(`Invalid UTC timestamp: ${iso}`)
  return value
}

const toIso = (millis: number) => new Date(millis).toISOString()

function lifecycleTestPrediction(arrival: AmanArrivalPrediction): AmanArrivalPrediction {
  const match = arrival.id.match(/^demo:(VTBD|VTBS):(\d+)$/i)
  if (!match) return arrival

  const index = Number(match[2])
  const originalLandingOffset = DEMO_ORIGINAL_LANDING_OFFSET_MINUTES[index]
  const etaFfOffset = DEMO_ETA_FF_OFFSET_MINUTES[index]
  if (originalLandingOffset == null || etaFfOffset === undefined) return arrival

  const nominalMs = Math.max(0, arrival.nominalStarSeconds) * 1000
  const originalNaturalLandingMs = toMillis(arrival.predictedIawpAt) + nominalMs
  const anchorMs = originalNaturalLandingMs - originalLandingOffset * 60_000
  const predictedIawpMs = etaFfOffset == null
    ? anchorMs + DEMO_FROZEN_LANDING_OFFSET_MINUTES * 60_000 - nominalMs
    : anchorMs + etaFfOffset * 60_000

  return { ...arrival, predictedIawpAt: toIso(predictedIawpMs) }
}

/**
 * Delay is strictly a planning value created by controller target movement.
 *
 * During the post-AUTO cascade pass, `arrival` is an AmanSequenceRow and therefore
 * contains the current AUTO TLDT. The first time the requested target differs from
 * that AUTO TLDT, capture the AUTO value as the controller baseline. That baseline
 * survives later live ETA-FF / AUTO TLDT changes, so vectoring or speed variation
 * cannot manufacture or erase TDLY. When the requested target returns to AUTO, the
 * baseline is cleared and TDLY returns to zero.
 */
export function calculateArrivalMetrics(
  arrival: AmanArrivalPrediction,
  targetLandingAt: string,
  planningBaselineLandingAt?: string,
): Omit<AmanSequenceRow, 'sequenceIndex' | 'autoShiftSeconds'> {
  const predictedIawpMs = toMillis(arrival.predictedIawpAt)
  const targetLandingMs = toMillis(targetLandingAt)
  const nominalMs = Math.max(0, arrival.nominalStarSeconds) * 1000
  const naturalLandingMs = predictedIawpMs + nominalMs
  const ttoMs = targetLandingMs - nominalMs

  let planningBaselineLandingMs = planningBaselineLandingAt
    ? toMillis(planningBaselineLandingAt)
    : targetLandingMs

  const currentAutoTldt = (arrival as Partial<AmanSequenceRow>).tldt
  if (!planningBaselineLandingAt && currentAutoTldt) {
    const currentAutoMs = toMillis(currentAutoTldt)
    const differsFromAuto = Math.abs(targetLandingMs - currentAutoMs) > 500

    if (differsFromAuto) {
      const existingBaseline = controllerDelayBaselineById.get(arrival.id)
      planningBaselineLandingMs = existingBaseline ?? currentAutoMs
      if (existingBaseline == null) controllerDelayBaselineById.set(arrival.id, currentAutoMs)
    } else {
      controllerDelayBaselineById.delete(arrival.id)
      planningBaselineLandingMs = targetLandingMs
    }
  }

  const delaySeconds = Math.round((targetLandingMs - planningBaselineLandingMs) / 1000)
  const delayMinutes = delaySeconds / 60

  return {
    ...arrival,
    naturalLandingAt: toIso(naturalLandingMs),
    tldt: toIso(targetLandingMs),
    tto: toIso(ttoMs),
    delaySeconds,
    delayMinutes,
    delayAction: classifyAmanDelay(delayMinutes),
  }
}

function optionalMillis(iso: string | null | undefined) {
  if (!iso) return null
  const value = new Date(iso).getTime()
  return Number.isFinite(value) ? value : null
}

/** Live ETA-FF minus the STABLE reference: negative = earlier (e.g. DCT), positive = later. */
export function etaFfDriftSeconds(arrival: Pick<AmanArrivalPrediction, 'predictedIawpAt' | 'etaFfReferenceAt'>) {
  const referenceMs = optionalMillis(arrival.etaFfReferenceAt)
  const liveMs = optionalMillis(arrival.predictedIawpAt)
  return referenceMs == null || liveMs == null ? 0 : Math.round((liveMs - referenceMs) / 1000)
}

/**
 * Sequence order key. A flight that has entered STABLE keeps its place from the
 * locked reference, so drifting earlier never jumps it ahead of its leader and
 * drifting later still cascades the followers behind it.
 */
function sequenceOrderLandingMs(arrival: AmanArrivalPrediction) {
  const etaFfMs = optionalMillis(arrival.etaFfReferenceAt) ?? toMillis(arrival.predictedIawpAt)
  return etaFfMs + Math.max(0, arrival.nominalStarSeconds) * 1000
}

function normalizedAircraftType(value: string | null | undefined) {
  return String(value || '').trim().toUpperCase()
}

function isA380(value: string | null | undefined) {
  const type = normalizedAircraftType(value)
  return type === 'A380' || type === 'A388'
}

function performanceCategory(arrival: Pick<AmanArrivalPrediction, 'aircraftType' | 'performanceCategory'>) {
  if (arrival.performanceCategory) return arrival.performanceCategory

  const id = String((arrival as { id?: string }).id || '').toLowerCase()
  if (id.startsWith('demo:')) {
    return DEMO_PERFORMANCE_CATEGORY_BY_TYPE[normalizedAircraftType(arrival.aircraftType)] ?? null
  }

  return cachedAircraftPerformanceCategory(arrival.aircraftType)
}

export function finalApproachSpecialSeparationSeconds(
  leader: Pick<AmanArrivalPrediction, 'aircraftType' | 'performanceCategory'>,
  follower: Pick<AmanArrivalPrediction, 'aircraftType' | 'performanceCategory'>,
) {
  if (isA380(leader.aircraftType)) {
    return nmToMinutesAtReferenceSpeed(FINAL_APPROACH_SPACING.BEHIND_A380_NM) * 60
  }

  const leaderCategory = performanceCategory(leader)
  const followerCategory = performanceCategory(follower)

  if (leaderCategory === 'B') {
    return followerCategory === 'B'
      ? FINAL_APPROACH_SPACING.B_BEHIND_B_SECONDS
      : FINAL_APPROACH_SPACING.OTHER_BEHIND_B_SECONDS
  }

  if (leaderCategory === 'A') {
    if (followerCategory === 'B') {
      return nmToMinutesAtReferenceSpeed(FINAL_APPROACH_SPACING.B_BEHIND_A_NM) * 60
    }
    if (followerCategory === 'C' || followerCategory === 'D') {
      return nmToMinutesAtReferenceSpeed(FINAL_APPROACH_SPACING.CD_BEHIND_A_NM) * 60
    }
  }

  return 0
}

type SeparationAircraft = Pick<AmanArrivalPrediction, 'aircraftType' | 'performanceCategory'>
  & Partial<Pick<AmanArrivalPrediction, 'wakeTurbulence'>>

function wakeCategory(value: string | null | undefined) {
  const category = String(value || '').trim().toUpperCase()
  return category === 'J' ? 'H' : category
}

/** Doc 4444 wake minimum at the reference speed; 0 when no wake minimum applies. */
export function wakeTurbulenceMinimumSeconds(
  leader: Partial<Pick<AmanArrivalPrediction, 'wakeTurbulence'>>,
  follower: Partial<Pick<AmanArrivalPrediction, 'wakeTurbulence'>>,
) {
  const distanceNm = AMAN_WAKE_TURBULENCE_MINIMA_NM[`${wakeCategory(leader.wakeTurbulence)}>${wakeCategory(follower.wakeTurbulence)}`]
  return distanceNm ? nmToMinutesAtReferenceSpeed(distanceNm) * 60 : 0
}

/**
 * Project special pairs (A380, category A/B) keep overriding the runway spacing as
 * before, but no pair may end below the wake turbulence minimum. Pass
 * `applyWake: false` only for parallel runways far enough apart that Doc 4444
 * 8.7.3.4.1 b) does not apply.
 */
export function resolveAmanPairwiseSeparationSeconds(
  leader: SeparationAircraft,
  follower: SeparationAircraft,
  landingSeparationSeconds: number,
  options: { applyWake?: boolean } = {},
) {
  const landing = Number.isFinite(landingSeparationSeconds) && landingSeparationSeconds >= 0
    ? landingSeparationSeconds
    : 0
  const special = finalApproachSpecialSeparationSeconds(leader, follower)
  const planned = special > 0 ? special : landing
  return options.applyWake === false ? planned : Math.max(planned, wakeTurbulenceMinimumSeconds(leader, follower))
}

function requiredSeparationSeconds(
  leader: AmanArrivalPrediction,
  follower: AmanArrivalPrediction,
  config: AmanSequenceConfig,
) {
  const runwayBaseSeconds = config.runwaySpacingSeconds[follower.runway]
  if (!Number.isFinite(runwayBaseSeconds) || runwayBaseSeconds < 0) {
    throw new Error(`Missing runway spacing for ${follower.runway}`)
  }

  const configuredPairwise = config.pairwiseSeparationSeconds
    ? config.pairwiseSeparationSeconds(leader, follower, runwayBaseSeconds)
    : runwayBaseSeconds
  const landingSeparation = Number.isFinite(configuredPairwise) && configuredPairwise >= 0
    ? configuredPairwise
    : runwayBaseSeconds

  return resolveAmanPairwiseSeparationSeconds(leader, follower, landingSeparation)
}

export function autoSequenceUnstableArrivals(
  arrivals: AmanArrivalPrediction[],
  config: AmanSequenceConfig,
): AmanSequenceRow[] {
  const byRunway = new Map<string, AmanArrivalPrediction[]>()

  for (const rawArrival of arrivals) {
    const arrival = lifecycleTestPrediction(rawArrival)
    const runway = arrival.runway.trim().toUpperCase()
    if (!runway) throw new Error(`Runway is required for ${arrival.callsign}`)
    const normalized = { ...arrival, runway }
    const group = `${airportFromPredictionId(arrival.id)}:${runway}`
    const bucket = byRunway.get(group) ?? []
    bucket.push(normalized)
    byRunway.set(group, bucket)
  }

  const rows: AmanSequenceRow[] = []

  for (const runwayArrivals of byRunway.values()) {
    const ordered = [...runwayArrivals].sort((a, b) =>
      sequenceOrderLandingMs(a) - sequenceOrderLandingMs(b) || a.callsign.localeCompare(b.callsign))

    let previous: AmanSequenceRow | null = null

    for (const arrival of ordered) {
      const naturalLandingMs = toMillis(arrival.predictedIawpAt) + Math.max(0, arrival.nominalStarSeconds) * 1000
      let targetLandingMs = naturalLandingMs

      if (previous) {
        const separationSeconds = requiredSeparationSeconds(previous, arrival, config)
        const earliestAllowedMs = toMillis(previous.tldt) + separationSeconds * 1000
        targetLandingMs = Math.max(targetLandingMs, earliestAllowedMs)
      }

      const targetLandingAt = toIso(targetLandingMs)
      const metrics = calculateArrivalMetrics(arrival, targetLandingAt, targetLandingAt)
      const row: AmanSequenceRow = {
        ...metrics,
        sequenceIndex: 0,
        autoShiftSeconds: Math.max(0, Math.round((targetLandingMs - naturalLandingMs) / 1000)),
      }
      rows.push(row)
      previous = row
    }
  }

  return rows
    .sort((a, b) => toMillis(a.tldt) - toMillis(b.tldt) || a.callsign.localeCompare(b.callsign))
    .map((row, index) => {
      const result = { ...row } as AmanSequenceRow
      Object.defineProperty(result, 'sequenceIndex', {
        enumerable: true,
        configurable: true,
        get: () => sequenceOrderRank(result, index + 1),
      })
      return result
    })
}

export function averageDelayMinutes(rows: Pick<AmanSequenceRow, 'delayMinutes'>[]) {
  if (!rows.length) return 0
  return rows.reduce((sum, row) => sum + row.delayMinutes, 0) / rows.length
}
