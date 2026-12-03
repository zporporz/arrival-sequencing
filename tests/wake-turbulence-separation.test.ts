import { describe, expect, it } from 'vitest'
import { applyManualTargetsWithCascade } from '../src/AppMaestroV24'
import {
  AMAN_DEFAULT_RUNWAY_SPACING_MINUTES,
  isAmanCloseParallelRunwayPair,
} from '../src/core/amanConstants'
import {
  autoSequenceUnstableArrivals,
  resolveAmanPairwiseSeparationSeconds,
  wakeTurbulenceMinimumSeconds,
  type AmanArrivalPrediction,
} from '../src/core/arrivalSequencing'
import type { AircraftPerformanceCategory } from '../src/core/api'

const nmSeconds = (nm: number) => nm / 140 * 3600

const aircraft = (aircraftType: string, wakeTurbulence: string | null, performanceCategory: AircraftPerformanceCategory) =>
  ({ aircraftType, wakeTurbulence, performanceCategory })

const B77W = aircraft('B77W', 'H', 'D')
const A388 = aircraft('A388', 'J', 'D')
const A320 = aircraft('A320', 'M', 'C')
const AT76 = aircraft('AT76', 'M', 'B')
const C172 = aircraft('C172', 'L', 'A')
const C208 = aircraft('C208', 'L', 'A')

function arrival(
  airport: 'VTBD' | 'VTBS',
  callsign: string,
  type: ReturnType<typeof aircraft>,
  runway: string,
  naturalLanding: string,
): AmanArrivalPrediction {
  return {
    id: `live:${airport}:${callsign}`,
    callsign,
    ...type,
    runway,
    refFix: 'NORTA',
    predictedIawpAt: new Date(Date.parse(naturalLanding) - 20 * 60_000).toISOString(),
    nominalStarSeconds: 20 * 60,
  }
}

const gapSeconds = (rows: { callsign: string; tldt: string }[], leader: string, follower: string) =>
  (Date.parse(rows.find((row) => row.callsign === follower)!.tldt)
    - Date.parse(rows.find((row) => row.callsign === leader)!.tldt)) / 1000

describe('Doc 4444 8.7.3.4 wake turbulence minima', () => {
  it.each([
    ['H', 'M', 5], ['H', 'L', 6], ['M', 'L', 5], ['J', 'M', 5], ['J', 'L', 6],
  ] as const)('requires %s followed by %s to be %d NM', (leader, follower, nm) => {
    expect(wakeTurbulenceMinimumSeconds({ wakeTurbulence: leader }, { wakeTurbulence: follower }))
      .toBeCloseTo(nmSeconds(nm), 6)
  })

  it.each([
    ['H', 'H'], ['M', 'M'], ['L', 'L'], ['M', 'H'], ['L', 'M'], [null, 'L'], ['H', null],
  ])('adds no wake minimum for %s followed by %s', (leader, follower) => {
    expect(wakeTurbulenceMinimumSeconds({ wakeTurbulence: leader }, { wakeTurbulence: follower })).toBe(0)
  })

  it('keeps light aircraft 6 NM behind a heavy where the runway spacing is shorter', () => {
    const vtbd21R = AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBD['21R'] * 60
    const vtbs19 = AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBS['19'] * 60
    expect(resolveAmanPairwiseSeparationSeconds(B77W, C172, vtbd21R)).toBeCloseTo(nmSeconds(6), 6)
    expect(resolveAmanPairwiseSeparationSeconds(B77W, C208, vtbs19)).toBeCloseTo(nmSeconds(6), 6)
  })

  it('does not change project special pairs that already meet the wake minimum', () => {
    const vtbs20L = AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBS['20L'] * 60
    expect(resolveAmanPairwiseSeparationSeconds(AT76, AT76, vtbs20L)).toBe(120)
    expect(resolveAmanPairwiseSeparationSeconds(A388, A320, vtbs20L)).toBeCloseTo(nmSeconds(7), 6)
    expect(resolveAmanPairwiseSeparationSeconds(A320, A320, vtbs20L)).toBeCloseTo(vtbs20L, 6)
  })

  it('can skip wake for widely spaced parallel runways', () => {
    expect(resolveAmanPairwiseSeparationSeconds(B77W, C172, 60, { applyWake: false })).toBe(60)
  })

  it('sequences a light aircraft behind a heavy with the wake minimum', () => {
    const rows = autoSequenceUnstableArrivals([
      arrival('VTBD', 'HVY1', B77W, '21R', '2026-12-03T10:00:00Z'),
      arrival('VTBD', 'LGT1', C172, '21R', '2026-12-03T10:00:30Z'),
    ], { runwaySpacingSeconds: { '21R': AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBD['21R'] * 60 } })
    expect(gapSeconds(rows, 'HVY1', 'LGT1')).toBeCloseTo(nmSeconds(6), 0)
  })
})

describe('wake minima between parallel runways', () => {
  it('treats only runways closer than 760 m as close parallels', () => {
    expect(isAmanCloseParallelRunwayPair('VTBD', '21R', '21L')).toBe(true)
    expect(isAmanCloseParallelRunwayPair('VTBD', '03L', '03R')).toBe(true)
    expect(isAmanCloseParallelRunwayPair('VTBS', '20R', '20L')).toBe(true)
    expect(isAmanCloseParallelRunwayPair('VTBS', '02L', '02R')).toBe(true)
    expect(isAmanCloseParallelRunwayPair('VTBS', '19', '20L')).toBe(false)
    expect(isAmanCloseParallelRunwayPair('VTBS', '19', '20R')).toBe(false)
    expect(isAmanCloseParallelRunwayPair('VTBS', '01', '02R')).toBe(false)
  })

  const cascade = (airport: 'VTBD' | 'VTBS', leaderRunway: string, followerRunway: string, spacing: Record<string, number>) => {
    const rows = autoSequenceUnstableArrivals([
      arrival(airport, 'HVY1', B77W, leaderRunway, '2026-12-03T10:00:00Z'),
      arrival(airport, 'LGT1', C172, followerRunway, '2026-12-03T10:00:20Z'),
    ], { runwaySpacingSeconds: spacing })
    return gapSeconds(applyManualTargetsWithCascade(rows, {}, spacing, {}), 'HVY1', 'LGT1')
  }

  it('applies the wake minimum across VTBD 21R/21L', () => {
    const spacing = { '21R': AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBD['21R'] * 60, '21L': AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBD['21L'] * 60 }
    expect(cascade('VTBD', '21R', '21L', spacing)).toBeGreaterThanOrEqual(nmSeconds(6) - 1)
  })

  it('applies the wake minimum across VTBS 20L/20R when both take arrivals', () => {
    const spacing = { '20L': AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBS['20L'] * 60, '20R': AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBS['20R'] * 60 }
    expect(cascade('VTBS', '20L', '20R', spacing)).toBeGreaterThanOrEqual(nmSeconds(6) - 1)
  })

  it('keeps the existing stagger between VTBS 19 and 20R', () => {
    const spacing = { '19': AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBS['19'] * 60, '20R': AMAN_DEFAULT_RUNWAY_SPACING_MINUTES.VTBS['20R'] * 60 }
    expect(cascade('VTBS', '19', '20R', spacing)).toBeCloseTo(60, 0)
  })
})
