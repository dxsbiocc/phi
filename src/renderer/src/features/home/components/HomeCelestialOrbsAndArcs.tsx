import { useId } from 'react'
import {
  buildOrientedMoonLitSvgPath,
  type CelestialArcGeometry,
  type CelestialPalette,
  type HomeCelestialState
} from '../lib/homeCelestial'
import { homeCopy } from '../lib/homeCopy'
import { buildMoonSurfaceStyles, buildSunSurfaceStyles } from '../lib/homeAtmosphereTextures'
import { LUNAR_CRATER_SPECS } from '../lib/homeSkyPalette'

function LunarCratersLayer({ subtle = false }: { subtle?: boolean }): React.JSX.Element {
  return (
    <div style={{ position: 'absolute', inset: 0, borderRadius: '50%', overflow: 'hidden' }}>
      {LUNAR_CRATER_SPECS.map(([cx, cy, size], idx) => (
        <span
          key={idx}
          style={{
            position: 'absolute',
            left: `${cx - size / 2}%`,
            top: `${cy - size / 2}%`,
            width: `${size}%`,
            height: `${size}%`,
            borderRadius: '50%',
            background: subtle ? 'rgba(130, 146, 174, 0.2)' : 'rgba(130, 146, 174, 0.34)',
            boxShadow: subtle
              ? 'none'
              : 'inset 1.2px 1.2px 2.2px rgba(24, 36, 64, 0.36), inset -0.8px -0.8px 1.4px rgba(255, 255, 255, 0.24)'
          }}
        />
      ))}
    </div>
  )
}

function OrbCorona({
  leftPct,
  topPct,
  coronaSize,
  coronaBg
}: {
  leftPct: string
  topPct: string
  coronaSize: number
  coronaBg: string
}): React.JSX.Element {
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute',
        left: leftPct,
        top: topPct,
        width: `${coronaSize}px`,
        height: `${coronaSize}px`,
        borderRadius: '50%',
        transform: 'translate(-50%, -50%)',
        background: coronaBg,
        pointerEvents: 'none'
      }}
    />
  )
}

export function SunBodyOverlay({
  arc,
  palette
}: {
  arc: CelestialArcGeometry
  palette: CelestialPalette
}): React.JSX.Element {
  const leftPct = `${((arc.orbX / arc.viewBoxWidth) * 100).toFixed(3)}%`
  const topPct = `${((arc.orbY / arc.viewBoxHeight) * 100).toFixed(3)}%`
  const visual = buildSunSurfaceStyles(palette.orbWarmth, palette.cloudDim)

  return (
    <>
      <OrbCorona
        leftPct={leftPct}
        topPct={topPct}
        coronaSize={visual.coronaSize}
        coronaBg={visual.coronaBg}
      />
      <div
        aria-hidden="true"
        data-phi-celestial-orb="sun"
        style={{
          position: 'absolute',
          left: leftPct,
          top: topPct,
          width: '64px',
          height: '64px',
          borderRadius: '50%',
          transform: 'translate(-50%, -50%)',
          boxShadow: visual.boxShadow,
          opacity: visual.opacity,
          pointerEvents: 'none'
        }}
      >
        <div
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: '50%',
            overflow: 'hidden',
            background: visual.surfaceBg
          }}
        />
        <div
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: '50%',
            background: visual.shadeBg,
            pointerEvents: 'none'
          }}
        />
      </div>
    </>
  )
}

function MoonLitMaskSvg({
  discSize,
  litPath,
  illumination,
  limbDeg,
  daytimeSky,
  surfaceBg,
  shadeBg
}: {
  discSize: number
  litPath: string
  illumination: number
  limbDeg: number
  daytimeSky: boolean
  surfaceBg: string
  shadeBg: string
}): React.JSX.Element {
  const maskSeed = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const maskId = `phi-moon-lit-${maskSeed}`
  const blurId = `phi-moon-term-${maskSeed}`
  const r = discSize / 2

  return (
    <svg
      width={discSize}
      height={discSize}
      viewBox={`${-r} ${-r} ${discSize} ${discSize}`}
      style={{ position: 'absolute', inset: 0, overflow: 'hidden', borderRadius: '50%' }}
    >
      <defs>
        <filter id={blurId} x="-25%" y="-25%" width="150%" height="150%">
          <feGaussianBlur stdDeviation="1.15" />
        </filter>
        <mask id={maskId}>
          <rect x={-r} y={-r} width={discSize} height={discSize} fill="black" />
          <path
            d={litPath}
            fill="white"
            transform={`rotate(${limbDeg})`}
            filter={illumination < 0.98 ? `url(#${blurId})` : undefined}
          />
        </mask>
      </defs>
      <foreignObject x={-r} y={-r} width={discSize} height={discSize} mask={`url(#${maskId})`}>
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            borderRadius: '50%',
            overflow: 'hidden',
            background: surfaceBg
          }}
        >
          <LunarCratersLayer subtle={daytimeSky} />
          <div
            style={{ position: 'absolute', inset: 0, borderRadius: '50%', background: shadeBg }}
          />
        </div>
      </foreignObject>
    </svg>
  )
}

function MoonEarthshineLayer({
  darkTheme,
  surfaceBg
}: {
  darkTheme: boolean
  surfaceBg: string
}): React.JSX.Element {
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        borderRadius: '50%',
        overflow: 'hidden',
        opacity: darkTheme ? 0.16 : 0.12,
        background: surfaceBg
      }}
    >
      <LunarCratersLayer subtle />
    </div>
  )
}

/**
 * Astronomically phase-masked 3D lunar disc whose illuminated limb rotates to
 * face the live Sun direction. During daytime ("日月同辉"), the unlit side
 * blends transparently into the sky scatter just like a real daylight Moon;
 * at night, faint earthshine dimly outlines the dark lunar hemisphere.
 */
export function MoonBodyOverlay({
  celestial,
  palette,
  darkTheme
}: {
  celestial: HomeCelestialState
  palette: CelestialPalette
  darkTheme: boolean
}): React.JSX.Element {
  const daytimeSky = celestial.sun.visible
  const discSize = daytimeSky ? 54 : 62
  const { arc } = celestial.moon
  const leftPct = `${((arc.orbX / arc.viewBoxWidth) * 100).toFixed(3)}%`
  const topPct = `${((arc.orbY / arc.viewBoxHeight) * 100).toFixed(3)}%`
  const visual = buildMoonSurfaceStyles(palette.cloudDim, darkTheme, {
    illumination: celestial.lunarIllumination,
    daytimeSky
  })
  const litPath = buildOrientedMoonLitSvgPath(discSize / 2 + 0.8, celestial.lunarIllumination)

  return (
    <>
      <OrbCorona
        leftPct={leftPct}
        topPct={topPct}
        coronaSize={visual.coronaSize}
        coronaBg={visual.coronaBg}
      />
      <div
        aria-hidden="true"
        data-phi-celestial-orb="moon"
        data-phi-moon-daytime={daytimeSky ? 'true' : undefined}
        style={{
          position: 'absolute',
          left: leftPct,
          top: topPct,
          width: `${discSize}px`,
          height: `${discSize}px`,
          borderRadius: '50%',
          transform: 'translate(-50%, -50%)',
          boxShadow: visual.boxShadow,
          opacity: visual.opacity,
          pointerEvents: 'none'
        }}
      >
        {!daytimeSky ? (
          <MoonEarthshineLayer darkTheme={darkTheme} surfaceBg={visual.surfaceBg} />
        ) : null}
        {litPath ? (
          <MoonLitMaskSvg
            discSize={discSize}
            litPath={litPath}
            illumination={celestial.lunarIllumination}
            limbDeg={celestial.moon.screenBrightLimbDeg}
            daytimeSky={daytimeSky}
            surfaceBg={visual.surfaceBg}
            shadeBg={visual.shadeBg}
          />
        ) : null}
      </div>
    </>
  )
}

function HorizonBaselineGuides({
  arc,
  palette,
  darkTheme
}: {
  arc: CelestialArcGeometry
  palette: CelestialPalette
  darkTheme: boolean
}): React.JSX.Element {
  const labelColor = darkTheme ? 'rgba(203, 213, 225, 0.44)' : 'rgba(71, 85, 105, 0.46)'
  const horizonStroke = darkTheme ? 'rgba(203, 213, 225, 0.08)' : 'rgba(71, 85, 105, 0.08)'
  const textStyle = { letterSpacing: '0.08em', userSelect: 'none' } as const

  return (
    <g>
      <line
        x1={arc.eastX - 24}
        y1={arc.horizonY}
        x2={arc.westX + 24}
        y2={arc.horizonY}
        stroke={horizonStroke}
        strokeWidth="1"
        strokeDasharray="3 8"
      />
      <circle cx={arc.eastX} cy={arc.horizonY} r="2.6" fill={palette.horizonDot} />
      <text
        x={arc.eastX - 22}
        y={arc.horizonY + 4}
        textAnchor="middle"
        fill={labelColor}
        fontSize="11.5"
        fontWeight="500"
        style={textStyle}
      >
        {homeCopy.eastShort}
      </text>
      <circle
        cx={arc.westX}
        cy={arc.horizonY}
        r="2.6"
        fill={palette.arcTrackStroke}
        stroke={palette.horizonDot}
        strokeWidth="1"
      />
      <text
        x={arc.westX + 22}
        y={arc.horizonY + 4}
        textAnchor="middle"
        fill={labelColor}
        fontSize="11.5"
        fontWeight="500"
        style={textStyle}
      >
        {homeCopy.westShort}
      </text>
    </g>
  )
}

export function CelestialArcSvg({
  celestial,
  palette,
  darkTheme
}: {
  celestial: HomeCelestialState
  palette: CelestialPalette
  darkTheme: boolean
}): React.JSX.Element {
  const arcIdSeed = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const activeArcGradId = `phi-celestial-active-arc-${arcIdSeed}`
  const dayMoonArcGradId = `phi-celestial-day-moon-arc-${arcIdSeed}`
  const baseArc = celestial.arc
  const showPrimaryArc = celestial.sun.visible || celestial.moon.renderVisible
  const secondaryTrackStroke = darkTheme ? 'rgba(199, 216, 255, 0.12)' : 'rgba(99, 102, 241, 0.11)'
  const moonStopStart = darkTheme ? 'rgba(205, 222, 255, 0.12)' : 'rgba(99, 102, 241, 0.1)'
  const moonStopEnd = darkTheme ? 'rgba(205, 222, 255, 0.42)' : 'rgba(99, 102, 241, 0.3)'

  return (
    <svg
      viewBox={`0 0 ${baseArc.viewBoxWidth} ${baseArc.viewBoxHeight}`}
      preserveAspectRatio="none"
      width="100%"
      height="100%"
      style={{ display: 'block', overflow: 'visible' }}
    >
      <defs>
        <linearGradient id={activeArcGradId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor={palette.arcActiveStroke} stopOpacity="0.16" />
          <stop offset="100%" stopColor={palette.arcActiveStroke} stopOpacity="0.86" />
        </linearGradient>
        <linearGradient id={dayMoonArcGradId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor={moonStopStart} />
          <stop offset="100%" stopColor={moonStopEnd} />
        </linearGradient>
      </defs>
      {celestial.coVisible ? (
        <g data-phi-celestial-secondary-arc="moon">
          <path
            d={celestial.moon.arc.fullArcPath}
            fill="none"
            stroke={secondaryTrackStroke}
            strokeWidth="1"
            strokeDasharray="3 8"
            strokeLinecap="round"
          />
          <path
            d={celestial.moon.arc.traversedArcPath}
            fill="none"
            stroke={`url(#${dayMoonArcGradId})`}
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </g>
      ) : null}
      <path
        d={baseArc.fullArcPath}
        fill="none"
        stroke={palette.arcTrackStroke}
        strokeWidth="1.2"
        strokeDasharray="5 7"
        strokeLinecap="round"
        opacity={showPrimaryArc ? 1 : 0.45}
      />
      {showPrimaryArc ? (
        <path
          d={baseArc.traversedArcPath}
          fill="none"
          stroke={`url(#${activeArcGradId})`}
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      ) : null}
      <HorizonBaselineGuides arc={baseArc} palette={palette} darkTheme={darkTheme} />
    </svg>
  )
}
