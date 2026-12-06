import { describe, expect, it } from 'vitest'
import { applyManualTargetsWithCascade, formatEtaFfDrift } from '../src/AppMaestroV24'
import {
  autoSequenceUnstableArrivals,
  etaFfDriftSeconds,
  type AmanArrivalPrediction,
} from '../src/core/arrivalSequencing'
import { canonicalAutoArrival } from '../realtime-worker/src/index.js'

const STAR_SECONDS = 13 * 60
const SPACING = { '21R': 120 }
const at = (minute: number) => new Date(Date.parse('2026-12-06T12:00:00Z') + minute * 60_000).toISOString()

function arrival(callsign: string, etaFfMinute: number, referenceMinute: number | null = null): AmanArrivalPrediction {
  return {
    id: `VTBD:${callsign}`,
    callsign,
    aircraftType: 'A320',
    wakeTurbulence: 'M',
    performanceCategory: 'C',
    runway: '21R',
    refFix: 'NAKON',
    predictedIawpAt: at(etaFfMinute),
    etaFfReferenceAt: referenceMinute == null ? null : at(referenceMinute),
    nominalStarSeconds: STAR_SECONDS,
  }
}

const sequence = (arrivals: AmanArrivalPrediction[]) =>
  applyManualTargetsWithCascade(autoSequenceUnstableArrivals(arrivals, { runwaySpacingSeconds: SPACING }), {}, SPACING, {})
const tldt = (rows: { callsign: string; tldt: string }[], callsign: string) =>
  Date.parse(rows.find((row) => row.callsign === callsign)!.tldt)

describe('STABLE ETA-FF reference with live drift', () => {
  it('moves the timeline bar with the live ETA when the aircraft gets a direct', () => {
    const rows = sequence([arrival('AIQ231', 7, 10)])
    expect(tldt(rows, 'AIQ231')).toBe(Date.parse(at(7)) + STAR_SECONDS * 1000)
    expect(etaFfDriftSeconds(rows[0])).toBe(-180)
  })

  it('does not jump a STABLE flight ahead of its leader when it drifts earlier', () => {
    const rows = sequence([arrival('LEAD1', 9, 9), arrival('AIQ231', 7, 10)])
    expect(tldt(rows, 'LEAD1')).toBe(Date.parse(at(9)) + STAR_SECONDS * 1000)
    expect(tldt(rows, 'AIQ231')).toBe(tldt(rows, 'LEAD1') + 120_000)
  })

  it('pushes the followers when a STABLE flight drifts later', () => {
    const rows = sequence([arrival('THA7147', 14, 10), arrival('FOLL1', 12)])
    expect(tldt(rows, 'THA7147')).toBe(Date.parse(at(14)) + STAR_SECONDS * 1000)
    expect(tldt(rows, 'FOLL1')).toBe(tldt(rows, 'THA7147') + 120_000)
  })

  it('keeps a controller target over the live drift and still reports the drift', () => {
    const rows = applyManualTargetsWithCascade(
      autoSequenceUnstableArrivals([arrival('AIQ231', 7, 10)], { runwaySpacingSeconds: SPACING }),
      { 'VTBD:AIQ231': at(30) },
      SPACING,
      {},
    )
    expect(tldt(rows, 'AIQ231')).toBe(Date.parse(at(30)))
    expect(etaFfDriftSeconds(rows[0])).toBe(-180)
  })

  it('formats the drift label and hides it inside the deadband', () => {
    expect(formatEtaFfDrift(-180)).toBe('ETA −3')
    expect(formatEtaFfDrift(90)).toBe('ETA +1.5')
    expect(formatEtaFfDrift(29)).toBeNull()
    expect(etaFfDriftSeconds({ predictedIawpAt: at(7), etaFfReferenceAt: null })).toBe(0)
  })

  it('shares the STABLE reference through the realtime snapshot for VTBD/VTBS', () => {
    expect(canonicalAutoArrival({ id: 'VTBD:AIQ231', predictedIawpAt: at(7), etaFfReferenceAt: at(10) }, null, 'VTBD'))
      .toEqual({ id: 'VTBD:AIQ231', predictedIawpAt: at(7), etaFfReferenceAt: at(10) })
    expect(canonicalAutoArrival({ id: 'VTBS:TEST1', predictedIawpAt: at(7), etaFfReferenceAt: 'bad' }, null, 'VTBS'))
      .toEqual({ id: 'VTBS:TEST1', predictedIawpAt: at(7) })
  })
})
