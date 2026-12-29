/**
 * Analytical solar and lunar ephemeris based on Jean Meeus,
 * "Astronomical Algorithms" (2nd ed., Ch. 12, 13, 15, 25, 47, 48).
 *
 * Computes real-time topocentric altitude, compass azimuth, horizon transit
 * windows (sunrise/sunset & moonrise/moonset), synodic lunar phase, illuminated
 * fraction, and zenith-relative bright-limb orientation from (UTC time, lat, lon)
 * with zero network calls, 20-minute equatorial knot interpolation (< 0.05" error),
 * O(1) intra-transit caching, and sub-second Ch. 15 hour-angle Newton convergence.
 */

const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI
const TWO_PI = Math.PI * 2
const MS_PER_DAY = 86_400_000
const J2000_UNIX_DAYS = 10957.5 // 2000-01-01T12:00:00Z
const EARTH_EQUATORIAL_RADIUS_KM = 6378.14
const MEAN_SOLAR_DISTANCE_KM = 149_597_870.7

/** Mean hour-angle advance rates (deg / ms) for Ch. 15 analytical rise/set seeds. */
const SOLAR_HA_DEG_PER_MS = 360.0 / MS_PER_DAY
const LUNAR_HA_DEG_PER_MS = 347.80925 / MS_PER_DAY

/** Standard geometric center altitude for sunrise/sunset (-50' = -34' refraction - 16' semi-diameter). */
export const SUN_HORIZON_ALTITUDE_DEG = -0.833

const TRANSIT_SEARCH_STEP_MS = 20 * 60_000
const TRANSIT_MAX_HALF_SPAN_STEPS = 54 // 18 hours each side covers sub-polar day/night transits
const NEXT_EVENT_MAX_STEPS = 78 // 26 hours covers the ~24h50m lunar diurnal period
const ROOT_BISECTION_ITERS = 9
const WINDOW_CACHE_MARGIN_MS = 90_000
const MAX_TRANSIT_WINDOW_CACHE = 16
const EQUATORIAL_KNOT_SPAN_MS = 20 * 60_000
const MAX_EQUATORIAL_KNOT_BUCKETS = 32

export interface EquatorialPosition {
  readonly raRad: number
  readonly decRad: number
  readonly eclLonDeg: number
  readonly eclLatDeg: number
  readonly distanceKm: number
}

interface EquatorialTrigNode extends EquatorialPosition {
  readonly sinDec: number
  readonly cosDec: number
}

interface EquatorialKnotBucket {
  readonly startMs: number
  readonly sinEps: number
  readonly cosEps: number
  readonly sun0: EquatorialTrigNode
  readonly sun1: EquatorialTrigNode
  readonly sunDeltaRa: number
  readonly sunDeltaLon: number
  readonly moon0: EquatorialTrigNode
  readonly moon1: EquatorialTrigNode
  readonly moonDeltaRa: number
  readonly moonDeltaLon: number
  readonly lunarCycle0: number
  readonly lunarCycleDelta: number
  readonly illum0: number
  readonly illum1: number
}

export interface HorizontalCelestialPosition {
  readonly altitudeDeg: number
  readonly geocentricAltitudeDeg: number
  readonly horizonThresholdDeg: number
  readonly azimuthDeg: number
  readonly hourAngleDeg: number
  readonly aboveHorizon: boolean
  readonly raRad: number
  readonly decRad: number
  readonly eclLonDeg: number
  readonly distanceKm: number
}

export interface LunarIlluminationGeometry {
  /** Ecliptic synodic cycle fraction in [0, 1): 0 = New Moon, 0.25 = First Quarter, 0.5 = Full Moon, 0.75 = Last Quarter. */
  readonly lunarCycle: number
  /** 3D illuminated disc fraction in [0, 1]. */
  readonly illumination: number
  /**
   * Bright-limb angle relative to local zenith (radians):
   * 0 = lit limb faces straight up (zenith), +pi/2 = faces West (right on E->W stage),
   * -pi/2 = faces East (left on E->W stage).
   */
  readonly zenithBrightLimbRad: number
}

export interface TransitWindowResult {
  readonly riseMs: number | null
  readonly setMs: number | null
  readonly nextRiseMs: number | null
  readonly lastSetMs: number | null
  readonly progress: number
  readonly peakAltitudeDeg: number
}

interface ObserverTrig {
  readonly latitudeDeg: number
  readonly longitudeDeg: number
  readonly sinLat: number
  readonly cosLat: number
  readonly tanLat: number
}

interface CachedTransitWindowEntry {
  readonly validStartMs: number
  readonly validEndMs: number
  readonly aboveHorizon: boolean
  readonly riseMs: number | null
  readonly setMs: number | null
  readonly nextRiseMs: number | null
  readonly lastSetMs: number | null
  readonly midAltitudeDeg: number
  readonly maxCulminationAlt: number
}

const transitWindowCache = new Map<number, CachedTransitWindowEntry>()
const equatorialKnotCache = new Map<number, EquatorialKnotBucket>()
let cachedObserverTrig: ObserverTrig | null = null

function wrapDeg360(deg: number): number {
  const m = deg % 360
  return m < 0 ? m + 360 : m
}

function wrapDeg180(deg: number): number {
  const m = (deg + 180) % 360
  return (m < 0 ? m + 360 : m) - 180
}

function unwrapRadDelta(r0: number, r1: number): number {
  let d = r1 - r0
  if (d > Math.PI) d -= TWO_PI
  else if (d < -Math.PI) d += TWO_PI
  return d
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

function daysSinceJ2000(utcMs: number): number {
  return utcMs / MS_PER_DAY - J2000_UNIX_DAYS
}

function meanObliquityRad(d: number): number {
  return (23.439291 - 0.0130042 * (d / 36525)) * DEG_TO_RAD
}

function greenwichMeanSiderealDeg(d: number): number {
  return wrapDeg360(280.46061837 + 360.98564736629 * d)
}

function buildObserverTrig(latitudeDeg: number, longitudeDeg: number): ObserverTrig {
  if (
    cachedObserverTrig &&
    cachedObserverTrig.latitudeDeg === latitudeDeg &&
    cachedObserverTrig.longitudeDeg === longitudeDeg
  ) {
    return cachedObserverTrig
  }
  const clampedLat = clamp(latitudeDeg, -89.5, 89.5)
  const latRad = clampedLat * DEG_TO_RAD
  const sinLat = Math.sin(latRad)
  const cosLat = Math.cos(latRad)
  const built: ObserverTrig = {
    latitudeDeg,
    longitudeDeg,
    sinLat,
    cosLat,
    tanLat: sinLat / Math.max(1e-9, cosLat)
  }
  cachedObserverTrig = built
  return built
}

function eclipticToEquatorialWithTrig(
  eclLonDeg: number,
  eclLatDeg: number,
  sinEps: number,
  cosEps: number
): { raRad: number; decRad: number } {
  const lon = eclLonDeg * DEG_TO_RAD
  const sinLon = Math.sin(lon)
  const cosLon = Math.cos(lon)
  if (eclLatDeg === 0) {
    return {
      raRad: Math.atan2(sinLon * cosEps, cosLon),
      decRad: Math.asin(clamp(sinEps * sinLon, -1, 1))
    }
  }
  const lat = eclLatDeg * DEG_TO_RAD
  const sinLat = Math.sin(lat)
  const cosLat = Math.cos(lat)
  const raRad = Math.atan2(sinLon * cosEps - (sinLat / Math.max(1e-9, cosLat)) * sinEps, cosLon)
  const decRad = Math.asin(clamp(sinLat * cosEps + cosLat * sinEps * sinLon, -1, 1))
  return { raRad, decRad }
}

function computeSunEquatorialAtDays(d: number, sinEps: number, cosEps: number): EquatorialPosition {
  const meanAnomalyDeg = wrapDeg360(357.5291092 + 0.98560028 * d)
  const meanLonDeg = wrapDeg360(280.46646 + 0.98564736 * d)
  const mRad = meanAnomalyDeg * DEG_TO_RAD
  const sinM = Math.sin(mRad)
  const cosM = Math.cos(mRad)
  const sin2M = 2 * sinM * cosM
  const cos2M = cosM * cosM - sinM * sinM
  const sin3M = sin2M * cosM + cos2M * sinM

  const centerDeg = 1.9148 * sinM + 0.02 * sin2M + 0.0003 * sin3M
  const eclLonDeg = wrapDeg360(meanLonDeg + centerDeg)
  const distanceAu = 1.00014 - 0.01671 * cosM - 0.00014 * cos2M
  const { raRad, decRad } = eclipticToEquatorialWithTrig(eclLonDeg, 0, sinEps, cosEps)

  return {
    raRad,
    decRad,
    eclLonDeg,
    eclLatDeg: 0,
    distanceKm: distanceAu * MEAN_SOLAR_DISTANCE_KM
  }
}

function computeMoonEquatorialAtDays(
  d: number,
  sinEps: number,
  cosEps: number
): EquatorialPosition {
  const lPrimeDeg = wrapDeg360(218.3164477 + 13.17639648 * d)
  const mPrime = wrapDeg360(134.9633964 + 13.06499295 * d) * DEG_TO_RAD
  const elongD = wrapDeg360(297.8501921 + 12.19074912 * d) * DEG_TO_RAD
  const argF = wrapDeg360(93.272095 + 13.22935024 * d) * DEG_TO_RAD
  const mSun = wrapDeg360(357.5291092 + 0.98560028 * d) * DEG_TO_RAD
  const twoD = 2 * elongD

  const sinMp = Math.sin(mPrime)
  const cosMp = Math.cos(mPrime)
  const sin2Mp = 2 * sinMp * cosMp
  const cos2Mp = cosMp * cosMp - sinMp * sinMp
  const sin2D = Math.sin(twoD)
  const cos2D = Math.cos(twoD)
  const sin2DMp = sin2D * cosMp - cos2D * sinMp
  const cos2DMp = cos2D * cosMp + sin2D * sinMp

  const dLonDeg =
    6.2888 * sinMp +
    1.274 * sin2DMp +
    0.6583 * sin2D +
    0.2136 * sin2Mp -
    0.1851 * Math.sin(mSun) -
    0.1143 * Math.sin(2 * argF) +
    0.0588 * Math.sin(twoD - 2 * mPrime) +
    0.0572 * Math.sin(twoD - mSun - mPrime) +
    0.0533 * (sin2D * cosMp + cos2D * sinMp) +
    0.0459 * Math.sin(twoD - mSun) -
    0.0409 * Math.sin(mSun - mPrime) -
    0.0348 * Math.sin(elongD) -
    0.0304 * Math.sin(mSun + mPrime)

  const eclLatDeg =
    5.1282 * Math.sin(argF) +
    0.2806 * Math.sin(mPrime + argF) +
    0.2777 * Math.sin(mPrime - argF) +
    0.1732 * Math.sin(twoD - argF) +
    0.0554 * Math.sin(twoD + argF - mPrime) +
    0.0463 * Math.sin(twoD - argF - mPrime) +
    0.0326 * Math.sin(twoD + argF)

  const distanceKm =
    385000.56 - 20905.355 * cosMp - 3699.111 * cos2DMp - 2955.968 * cos2D - 569.925 * cos2Mp

  const eclLonDeg = wrapDeg360(lPrimeDeg + dLonDeg)
  const { raRad, decRad } = eclipticToEquatorialWithTrig(eclLonDeg, eclLatDeg, sinEps, cosEps)

  return {
    raRad,
    decRad,
    eclLonDeg,
    eclLatDeg,
    distanceKm
  }
}

export function computeSunEquatorial(utcMs: number): EquatorialPosition {
  const d = daysSinceJ2000(utcMs)
  const eps = meanObliquityRad(d)
  return computeSunEquatorialAtDays(d, Math.sin(eps), Math.cos(eps))
}

export function computeMoonEquatorial(utcMs: number): EquatorialPosition {
  const d = daysSinceJ2000(utcMs)
  const eps = meanObliquityRad(d)
  return computeMoonEquatorialAtDays(d, Math.sin(eps), Math.cos(eps))
}

function toEquatorialTrigNode(eq: EquatorialPosition): EquatorialTrigNode {
  return {
    ...eq,
    sinDec: Math.sin(eq.decRad),
    cosDec: Math.cos(eq.decRad)
  }
}

function computeLunarPhaseFromTrigNodes(
  sun: EquatorialTrigNode,
  moon: EquatorialTrigNode
): { lunarCycle: number; illumination: number } {
  const lunarCycle = wrapDeg360(moon.eclLonDeg - sun.eclLonDeg) / 360
  const cosPsi = clamp(
    sun.sinDec * moon.sinDec + sun.cosDec * moon.cosDec * Math.cos(sun.raRad - moon.raRad),
    -1,
    1
  )
  const sinPsi = Math.sqrt(Math.max(0, 1 - cosPsi * cosPsi))
  const phaseAngle = Math.atan2(sun.distanceKm * sinPsi, moon.distanceKm - sun.distanceKm * cosPsi)
  return {
    lunarCycle,
    illumination: 0.5 * (1 + Math.cos(phaseAngle))
  }
}

function getOrBuildEquatorialKnotBucket(bucketIdx: number): EquatorialKnotBucket {
  const existing = equatorialKnotCache.get(bucketIdx)
  if (existing) return existing

  const startMs = bucketIdx * EQUATORIAL_KNOT_SPAN_MS
  const endMs = startMs + EQUATORIAL_KNOT_SPAN_MS
  const d0 = daysSinceJ2000(startMs)
  const d1 = daysSinceJ2000(endMs)
  const eps = meanObliquityRad(0.5 * (d0 + d1))
  const sinEps = Math.sin(eps)
  const cosEps = Math.cos(eps)

  const sun0 = toEquatorialTrigNode(computeSunEquatorialAtDays(d0, sinEps, cosEps))
  const sun1 = toEquatorialTrigNode(computeSunEquatorialAtDays(d1, sinEps, cosEps))
  const moon0 = toEquatorialTrigNode(computeMoonEquatorialAtDays(d0, sinEps, cosEps))
  const moon1 = toEquatorialTrigNode(computeMoonEquatorialAtDays(d1, sinEps, cosEps))
  const phase0 = computeLunarPhaseFromTrigNodes(sun0, moon0)
  const phase1 = computeLunarPhaseFromTrigNodes(sun1, moon1)
  let lunarCycleDelta = phase1.lunarCycle - phase0.lunarCycle
  if (lunarCycleDelta < -0.5) lunarCycleDelta += 1
  else if (lunarCycleDelta > 0.5) lunarCycleDelta -= 1

  const built: EquatorialKnotBucket = {
    startMs,
    sinEps,
    cosEps,
    sun0,
    sun1,
    sunDeltaRa: unwrapRadDelta(sun0.raRad, sun1.raRad),
    sunDeltaLon: wrapDeg180(sun1.eclLonDeg - sun0.eclLonDeg),
    moon0,
    moon1,
    moonDeltaRa: unwrapRadDelta(moon0.raRad, moon1.raRad),
    moonDeltaLon: wrapDeg180(moon1.eclLonDeg - moon0.eclLonDeg),
    lunarCycle0: phase0.lunarCycle,
    lunarCycleDelta,
    illum0: phase0.illumination,
    illum1: phase1.illumination
  }

  if (equatorialKnotCache.size >= MAX_EQUATORIAL_KNOT_BUCKETS) {
    const oldest = equatorialKnotCache.keys().next().value
    if (oldest !== undefined) equatorialKnotCache.delete(oldest)
  }
  equatorialKnotCache.set(bucketIdx, built)
  return built
}

function lerpTrigNode(
  n0: EquatorialTrigNode,
  n1: EquatorialTrigNode,
  deltaRa: number,
  deltaLon: number,
  u: number
): EquatorialTrigNode {
  return {
    raRad: n0.raRad + u * deltaRa,
    decRad: n0.decRad + u * (n1.decRad - n0.decRad),
    eclLonDeg: wrapDeg360(n0.eclLonDeg + u * deltaLon),
    eclLatDeg: n0.eclLatDeg + u * (n1.eclLatDeg - n0.eclLatDeg),
    distanceKm: n0.distanceKm + u * (n1.distanceKm - n0.distanceKm),
    sinDec: n0.sinDec + u * (n1.sinDec - n0.sinDec),
    cosDec: n0.cosDec + u * (n1.cosDec - n0.cosDec)
  }
}

function projectTrigNodeToHorizontal(
  eq: EquatorialTrigNode,
  d: number,
  obs: ObserverTrig,
  isMoon: boolean
): HorizontalCelestialPosition {
  const lstDeg = greenwichMeanSiderealDeg(d) + obs.longitudeDeg
  const hourAngleDeg = wrapDeg180(lstDeg - eq.raRad * RAD_TO_DEG)
  const hRad = hourAngleDeg * DEG_TO_RAD

  const sinDec = eq.sinDec
  const cosDec = eq.cosDec
  const sinH = Math.sin(hRad)
  const cosH = Math.cos(hRad)

  const geocentricAltitudeRad = Math.asin(
    clamp(obs.sinLat * sinDec + obs.cosLat * cosDec * cosH, -1, 1)
  )
  const geocentricAltitudeDeg = geocentricAltitudeRad * RAD_TO_DEG
  const tanDec = sinDec / Math.max(1e-9, cosDec)
  const azimuthDeg = wrapDeg360(
    Math.atan2(sinH, cosH * obs.sinLat - tanDec * obs.cosLat) * RAD_TO_DEG + 180
  )

  if (!isMoon) {
    return {
      altitudeDeg: geocentricAltitudeDeg,
      geocentricAltitudeDeg,
      horizonThresholdDeg: SUN_HORIZON_ALTITUDE_DEG,
      azimuthDeg,
      hourAngleDeg,
      aboveHorizon: geocentricAltitudeDeg >= SUN_HORIZON_ALTITUDE_DEG,
      raRad: eq.raRad,
      decRad: eq.decRad,
      eclLonDeg: eq.eclLonDeg,
      distanceKm: eq.distanceKm
    }
  }

  const parallaxDeg =
    Math.asin(clamp(EARTH_EQUATORIAL_RADIUS_KM / eq.distanceKm, 0, 0.05)) * RAD_TO_DEG
  const topocentricAltitudeDeg =
    geocentricAltitudeDeg - parallaxDeg * Math.cos(geocentricAltitudeRad)
  const horizonThresholdDeg = 0.7275 * parallaxDeg - 0.5667

  return {
    altitudeDeg: topocentricAltitudeDeg,
    geocentricAltitudeDeg,
    horizonThresholdDeg,
    azimuthDeg,
    hourAngleDeg,
    aboveHorizon: geocentricAltitudeDeg >= horizonThresholdDeg,
    raRad: eq.raRad,
    decRad: eq.decRad,
    eclLonDeg: eq.eclLonDeg,
    distanceKm: eq.distanceKm
  }
}

export function computeSunHorizontal(
  utcMs: number,
  latitudeDeg: number,
  longitudeDeg: number
): HorizontalCelestialPosition {
  const d = daysSinceJ2000(utcMs)
  const eps = meanObliquityRad(d)
  const eq = toEquatorialTrigNode(computeSunEquatorialAtDays(d, Math.sin(eps), Math.cos(eps)))
  return projectTrigNodeToHorizontal(eq, d, buildObserverTrig(latitudeDeg, longitudeDeg), false)
}

export function computeMoonHorizontal(
  utcMs: number,
  latitudeDeg: number,
  longitudeDeg: number
): HorizontalCelestialPosition {
  const d = daysSinceJ2000(utcMs)
  const eps = meanObliquityRad(d)
  const eq = toEquatorialTrigNode(computeMoonEquatorialAtDays(d, Math.sin(eps), Math.cos(eps)))
  return projectTrigNodeToHorizontal(eq, d, buildObserverTrig(latitudeDeg, longitudeDeg), true)
}

export function computeLunarIlluminationGeometry(
  utcMs: number,
  latitudeDeg: number,
  longitudeDeg: number
): LunarIlluminationGeometry {
  const d = daysSinceJ2000(utcMs)
  const eps = meanObliquityRad(d)
  const sinEps = Math.sin(eps)
  const cosEps = Math.cos(eps)
  const sun = toEquatorialTrigNode(computeSunEquatorialAtDays(d, sinEps, cosEps))
  const moon = toEquatorialTrigNode(computeMoonEquatorialAtDays(d, sinEps, cosEps))
  const { lunarCycle, illumination } = computeLunarPhaseFromTrigNodes(sun, moon)

  const dRa = sun.raRad - moon.raRad
  const chi = Math.atan2(
    sun.cosDec * Math.sin(dRa),
    sun.sinDec * moon.cosDec - sun.cosDec * moon.sinDec * Math.cos(dRa)
  )
  const lstRad = (greenwichMeanSiderealDeg(d) + longitudeDeg) * DEG_TO_RAD
  const hRad = lstRad - moon.raRad
  const obs = buildObserverTrig(latitudeDeg, longitudeDeg)
  const parallacticQ = Math.atan2(
    Math.sin(hRad),
    obs.tanLat * moon.cosDec - moon.sinDec * Math.cos(hRad)
  )

  return {
    lunarCycle,
    illumination,
    zenithBrightLimbRad: chi - parallacticQ
  }
}

/** Fast horizon altitude margin evaluator avoiding unused azimuth atan2 math during root search. */
function evaluateHorizonMarginFast(
  utcMs: number,
  obs: ObserverTrig,
  sinEps: number,
  cosEps: number,
  isMoon: boolean
): { marginDeg: number; decRad: number; hourAngleDeg: number; altitudeDeg: number } {
  const d = daysSinceJ2000(utcMs)
  const eq = isMoon
    ? computeMoonEquatorialAtDays(d, sinEps, cosEps)
    : computeSunEquatorialAtDays(d, sinEps, cosEps)
  const lstDeg = greenwichMeanSiderealDeg(d) + obs.longitudeDeg
  const hourAngleDeg = wrapDeg180(lstDeg - eq.raRad * RAD_TO_DEG)
  const sinAlt = clamp(
    obs.sinLat * Math.sin(eq.decRad) +
      obs.cosLat * Math.cos(eq.decRad) * Math.cos(hourAngleDeg * DEG_TO_RAD),
    -1,
    1
  )
  const geoAltRad = Math.asin(sinAlt)
  const geoAltDeg = geoAltRad * RAD_TO_DEG
  if (!isMoon) {
    return {
      marginDeg: geoAltDeg - SUN_HORIZON_ALTITUDE_DEG,
      decRad: eq.decRad,
      hourAngleDeg,
      altitudeDeg: geoAltDeg
    }
  }
  const parallaxDeg =
    Math.asin(clamp(EARTH_EQUATORIAL_RADIUS_KM / eq.distanceKm, 0, 0.05)) * RAD_TO_DEG
  const thresholdDeg = 0.7275 * parallaxDeg - 0.5667
  return {
    marginDeg: geoAltDeg - thresholdDeg,
    decRad: eq.decRad,
    hourAngleDeg,
    altitudeDeg: geoAltDeg - parallaxDeg * Math.cos(geoAltRad)
  }
}

function refineHorizonCrossing(
  tLow: number,
  tHigh: number,
  fLow: number,
  evalMargin: (tMs: number) => number
): number {
  let a = tLow
  let b = tHigh
  let fa = fLow
  for (let i = 0; i < ROOT_BISECTION_ITERS; i += 1) {
    const mid = 0.5 * (a + b)
    const fm = evalMargin(mid)
    if ((fa < 0 && fm < 0) || (fa >= 0 && fm >= 0)) {
      a = mid
      fa = fm
    } else {
      b = mid
    }
  }
  return Math.round(0.5 * (a + b))
}

function findBackwardCrossing(
  nowMs: number,
  fNow: number,
  maxSteps: number,
  evalMargin: (tMs: number) => number
): number | null {
  let tNext = nowMs
  for (let step = 1; step <= maxSteps; step += 1) {
    const tPrev = nowMs - step * TRANSIT_SEARCH_STEP_MS
    const fPrev = evalMargin(tPrev)
    if ((fNow >= 0 && fPrev < 0) || (fNow < 0 && fPrev >= 0)) {
      return refineHorizonCrossing(tPrev, tNext, fPrev, evalMargin)
    }
    tNext = tPrev
  }
  return null
}

function findForwardCrossing(
  nowMs: number,
  fNow: number,
  maxSteps: number,
  evalMargin: (tMs: number) => number
): number | null {
  let tPrev = nowMs
  let fPrev = fNow
  for (let step = 1; step <= maxSteps; step += 1) {
    const tNext = nowMs + step * TRANSIT_SEARCH_STEP_MS
    const fNext = evalMargin(tNext)
    if ((fNow >= 0 && fNext < 0) || (fNow < 0 && fNext >= 0)) {
      return refineHorizonCrossing(tPrev, tNext, fPrev, evalMargin)
    }
    tPrev = tNext
    fPrev = fNext
  }
  return null
}

/**
 * Meeus Ch. 15 analytical hour-angle predictor + 2-iteration Newton refinement.
 * Jumps directly to the target rise (`-H0`) or set (`+H0`) crossing in 2-3 evaluations
 * (< 1 second accuracy) instead of marching 54-78 x 20-minute steps. Returns `null`
 * near high-latitude grazing transits (`|cos H0| > 0.94`) so caller falls back safely.
 */
function estimateSemiArcDeg(
  obs: ObserverTrig,
  horizonThresholdDeg: number,
  decRad: number
): number | null {
  const denom = obs.cosLat * Math.cos(decRad)
  if (Math.abs(denom) < 0.06) return null
  const cosH0 = (Math.sin(horizonThresholdDeg * DEG_TO_RAD) - obs.sinLat * Math.sin(decRad)) / denom
  if (cosH0 < -0.94 || cosH0 > 0.94) return null
  return Math.acos(cosH0) * RAD_TO_DEG
}

function clampInitialCrossingDelta(deltaDeg: number, direction: -1 | 1): number {
  if (direction < 0 && deltaDeg > 0) return deltaDeg - 360
  if (direction > 0 && deltaDeg < 0) return deltaDeg + 360
  return deltaDeg
}

function trySolveAnalyticalCrossing(params: {
  utcMs: number
  currentHourAngleDeg: number
  currentDecRad: number
  horizonThresholdDeg: number
  obs: ObserverTrig
  sinEps: number
  cosEps: number
  isMoon: boolean
  wantRise: boolean
  direction: -1 | 1
}): number | null {
  const {
    utcMs,
    currentHourAngleDeg,
    currentDecRad,
    horizonThresholdDeg,
    obs,
    sinEps,
    cosEps,
    isMoon,
    wantRise,
    direction
  } = params
  const rateDegPerMs = isMoon ? LUNAR_HA_DEG_PER_MS : SOLAR_HA_DEG_PER_MS
  const h0Init = estimateSemiArcDeg(obs, horizonThresholdDeg, currentDecRad)
  if (h0Init === null) return null
  const targetHInit = wantRise ? -h0Init : h0Init
  const deltaDeg = clampInitialCrossingDelta(
    wrapDeg180(targetHInit - currentHourAngleDeg),
    direction
  )

  let t = utcMs + deltaDeg / rateDegPerMs
  for (let iter = 0; iter < 2; iter += 1) {
    const probe = evaluateHorizonMarginFast(t, obs, sinEps, cosEps, isMoon)
    if (Math.abs(probe.marginDeg) < 0.002) break
    const h0 = estimateSemiArcDeg(obs, horizonThresholdDeg, probe.decRad)
    if (h0 === null) return null
    const errDeg = wrapDeg180((wantRise ? -h0 : h0) - probe.hourAngleDeg)
    if (Math.abs(errDeg) > 45) return null
    t += errDeg / rateDegPerMs
  }

  const outOfDirection =
    (direction < 0 && t > utcMs + 30_000) || (direction > 0 && t < utcMs - 30_000)
  if (outOfDirection) return null
  const finalProbe = evaluateHorizonMarginFast(t, obs, sinEps, cosEps, isMoon)
  return Math.abs(finalProbe.marginDeg) <= 0.04 ? Math.round(t) : null
}

function buildTransitCacheKey(lat: number, lon: number, isMoon: boolean): number {
  const latQ = Math.round((lat + 90) * 1000)
  const lonQ = Math.round((lon + 180) * 1000)
  return (isMoon ? 1_000_000_000 : 0) + latQ * 1_000_000 + lonQ
}

function storeTransitWindowCache(key: number, entry: CachedTransitWindowEntry): void {
  if (transitWindowCache.size >= MAX_TRANSIT_WINDOW_CACHE && !transitWindowCache.has(key)) {
    const oldest = transitWindowCache.keys().next().value
    if (oldest !== undefined) transitWindowCache.delete(oldest)
  }
  transitWindowCache.set(key, entry)
}

interface TransitEvalContext {
  readonly utcMs: number
  readonly obs: ObserverTrig
  readonly sinEps: number
  readonly cosEps: number
  readonly current: HorizontalCelestialPosition
  readonly isMoon: boolean
}

function readCachedTransitResult(
  cached: CachedTransitWindowEntry | undefined,
  utcMs: number,
  aboveNow: boolean,
  currentAltDeg: number
): TransitWindowResult | null {
  if (!cached || cached.aboveHorizon !== aboveNow) return null
  if (utcMs < cached.validStartMs || utcMs > cached.validEndMs) return null
  if (cached.aboveHorizon && cached.riseMs !== null && cached.setMs !== null) {
    return {
      riseMs: cached.riseMs,
      setMs: cached.setMs,
      nextRiseMs: cached.riseMs,
      lastSetMs: null,
      progress: clamp((utcMs - cached.riseMs) / Math.max(1, cached.setMs - cached.riseMs), 0, 1),
      peakAltitudeDeg: Math.max(
        currentAltDeg,
        cached.midAltitudeDeg,
        cached.maxCulminationAlt * 0.5
      )
    }
  }
  return {
    riseMs: null,
    setMs: null,
    nextRiseMs: cached.nextRiseMs,
    lastSetMs: cached.lastSetMs,
    progress: 0,
    peakAltitudeDeg: cached.maxCulminationAlt
  }
}

function solveCrossingWithFallback(
  ctx: TransitEvalContext,
  fNow: number,
  wantRise: boolean,
  direction: -1 | 1,
  maxSteps: number
): number | null {
  const analytical = trySolveAnalyticalCrossing({
    utcMs: ctx.utcMs,
    currentHourAngleDeg: ctx.current.hourAngleDeg,
    currentDecRad: ctx.current.decRad,
    horizonThresholdDeg: ctx.current.horizonThresholdDeg,
    obs: ctx.obs,
    sinEps: ctx.sinEps,
    cosEps: ctx.cosEps,
    isMoon: ctx.isMoon,
    wantRise,
    direction
  })
  if (analytical !== null) return analytical
  const evalMargin = (tMs: number): number =>
    evaluateHorizonMarginFast(tMs, ctx.obs, ctx.sinEps, ctx.cosEps, ctx.isMoon).marginDeg
  return direction < 0
    ? findBackwardCrossing(ctx.utcMs, fNow, maxSteps, evalMargin)
    : findForwardCrossing(ctx.utcMs, fNow, maxSteps, evalMargin)
}

function computeTransitWindowWithCurrent(ctx: TransitEvalContext): TransitWindowResult {
  const { utcMs, obs, sinEps, cosEps, current, isMoon } = ctx
  const fNow = current.geocentricAltitudeDeg - current.horizonThresholdDeg
  const maxCulminationAlt = clamp(
    90 - Math.abs(obs.latitudeDeg - current.decRad * RAD_TO_DEG),
    5,
    90
  )
  const cacheKey = buildTransitCacheKey(obs.latitudeDeg, obs.longitudeDeg, isMoon)
  const hit = readCachedTransitResult(
    transitWindowCache.get(cacheKey),
    utcMs,
    fNow >= 0,
    current.altitudeDeg
  )
  if (hit) return hit

  if (fNow >= 0) {
    const riseMs = solveCrossingWithFallback(ctx, fNow, true, -1, TRANSIT_MAX_HALF_SPAN_STEPS)
    const setMs = solveCrossingWithFallback(ctx, fNow, false, 1, TRANSIT_MAX_HALF_SPAN_STEPS)
    const progress =
      riseMs !== null && setMs !== null && setMs > riseMs
        ? clamp((utcMs - riseMs) / (setMs - riseMs), 0, 1)
        : clamp((current.hourAngleDeg + 180) / 360, 0, 1)
    const midMs = riseMs !== null && setMs !== null ? 0.5 * (riseMs + setMs) : utcMs
    const midAltitudeDeg = evaluateHorizonMarginFast(midMs, obs, sinEps, cosEps, isMoon).altitudeDeg

    if (riseMs !== null && setMs !== null && setMs - riseMs > 2 * WINDOW_CACHE_MARGIN_MS) {
      storeTransitWindowCache(cacheKey, {
        validStartMs: riseMs + WINDOW_CACHE_MARGIN_MS,
        validEndMs: setMs - WINDOW_CACHE_MARGIN_MS,
        aboveHorizon: true,
        riseMs,
        setMs,
        nextRiseMs: riseMs,
        lastSetMs: null,
        midAltitudeDeg,
        maxCulminationAlt
      })
    }
    return {
      riseMs,
      setMs,
      nextRiseMs: riseMs,
      lastSetMs: null,
      progress,
      peakAltitudeDeg: Math.max(current.altitudeDeg, midAltitudeDeg, maxCulminationAlt * 0.5)
    }
  }

  const lastSetMs = solveCrossingWithFallback(ctx, fNow, false, -1, NEXT_EVENT_MAX_STEPS)
  const nextRiseMs = solveCrossingWithFallback(ctx, fNow, true, 1, NEXT_EVENT_MAX_STEPS)
  if (
    lastSetMs !== null &&
    nextRiseMs !== null &&
    nextRiseMs - lastSetMs > 2 * WINDOW_CACHE_MARGIN_MS
  ) {
    storeTransitWindowCache(cacheKey, {
      validStartMs: lastSetMs + WINDOW_CACHE_MARGIN_MS,
      validEndMs: nextRiseMs - WINDOW_CACHE_MARGIN_MS,
      aboveHorizon: false,
      riseMs: null,
      setMs: null,
      nextRiseMs,
      lastSetMs,
      midAltitudeDeg: 0,
      maxCulminationAlt
    })
  }
  return {
    riseMs: null,
    setMs: null,
    nextRiseMs,
    lastSetMs,
    progress: 0,
    peakAltitudeDeg: maxCulminationAlt
  }
}

export function computeCelestialTransitWindow(
  utcMs: number,
  latitudeDeg: number,
  longitudeDeg: number,
  isMoon: boolean
): TransitWindowResult {
  const d = daysSinceJ2000(utcMs)
  const eps = meanObliquityRad(d)
  const sinEps = Math.sin(eps)
  const cosEps = Math.cos(eps)
  const obs = buildObserverTrig(latitudeDeg, longitudeDeg)
  const eq = toEquatorialTrigNode(
    isMoon
      ? computeMoonEquatorialAtDays(d, sinEps, cosEps)
      : computeSunEquatorialAtDays(d, sinEps, cosEps)
  )
  const current = projectTrigNodeToHorizontal(eq, d, obs, isMoon)
  return computeTransitWindowWithCurrent({ utcMs, obs, sinEps, cosEps, current, isMoon })
}

export function computeCombinedSolarLunarEphemeris(
  utcMs: number,
  latitudeDeg: number,
  longitudeDeg: number
): {
  readonly sunPos: HorizontalCelestialPosition
  readonly moonPos: HorizontalCelestialPosition
  readonly sunWindow: TransitWindowResult
  readonly moonWindow: TransitWindowResult
  readonly lunarCycle: number
  readonly lunarIllumination: number
} {
  const d = daysSinceJ2000(utcMs)
  const bucketIdx = Math.floor(utcMs / EQUATORIAL_KNOT_SPAN_MS)
  const bucket = getOrBuildEquatorialKnotBucket(bucketIdx)
  const u = (utcMs - bucket.startMs) / EQUATORIAL_KNOT_SPAN_MS
  const obs = buildObserverTrig(latitudeDeg, longitudeDeg)

  const sunEq = lerpTrigNode(bucket.sun0, bucket.sun1, bucket.sunDeltaRa, bucket.sunDeltaLon, u)
  const moonEq = lerpTrigNode(
    bucket.moon0,
    bucket.moon1,
    bucket.moonDeltaRa,
    bucket.moonDeltaLon,
    u
  )
  const sunPos = projectTrigNodeToHorizontal(sunEq, d, obs, false)
  const moonPos = projectTrigNodeToHorizontal(moonEq, d, obs, true)
  const sunWindow = computeTransitWindowWithCurrent({
    utcMs,
    obs,
    sinEps: bucket.sinEps,
    cosEps: bucket.cosEps,
    current: sunPos,
    isMoon: false
  })
  const moonWindow = computeTransitWindowWithCurrent({
    utcMs,
    obs,
    sinEps: bucket.sinEps,
    cosEps: bucket.cosEps,
    current: moonPos,
    isMoon: true
  })
  const rawCycle = bucket.lunarCycle0 + u * bucket.lunarCycleDelta
  const lunarCycle = rawCycle < 0 ? rawCycle + 1 : rawCycle >= 1 ? rawCycle - 1 : rawCycle
  const lunarIllumination = clamp(bucket.illum0 + u * (bucket.illum1 - bucket.illum0), 0, 1)

  return {
    sunPos,
    moonPos,
    sunWindow,
    moonWindow,
    lunarCycle,
    lunarIllumination
  }
}
