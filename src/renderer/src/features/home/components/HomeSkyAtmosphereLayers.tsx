import { memo, useMemo } from 'react'
import { Box } from '@mui/material'
import {
  buildDiffuseFogSheetBg,
  buildSculptedCloudSprite,
  CLOUD_CLUMP_SPECS,
  FOG_LAYER_MASK_GROUND,
  FOG_LAYER_MASK_MID,
  FOG_MIST_STRATA,
  type resolveCloudTintTone
} from '../lib/homeAtmosphereTextures'

type CloudTintTone = ReturnType<typeof resolveCloudTintTone>

const CLOUD_BANKS_ANIMATED_SX = {
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
  pointerEvents: 'none',
  transition: 'opacity 1.6s ease'
} as const

const CLOUD_BANKS_STATIC_SX = {
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
  pointerEvents: 'none',
  transition: 'none'
} as const

const FOG_OVERLAY_SX = {
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
  pointerEvents: 'none'
} as const

const FOG_VEIL_DARK_STYLE: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  background:
    'linear-gradient(180deg, rgba(164, 184, 210, 0.05) 0%, rgba(186, 204, 226, 0.14) 55%, rgba(164, 184, 210, 0.26) 100%)'
}

const FOG_VEIL_LIGHT_STYLE: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  background:
    'linear-gradient(180deg, rgba(255, 255, 255, 0.18) 0%, rgba(248, 250, 252, 0.42) 58%, rgba(241, 245, 249, 0.68) 100%)'
}

/**
 * Distinct, varied-shape billowing cloud clumps that drift at differential speeds
 * while independently gathering and dispersing ("云聚云散") on the GPU compositor.
 */
export const VolumetricCloudBanks = memo(function VolumetricCloudBanks({
  cloudCover,
  cloudOpacity,
  tone,
  prefersReducedMotion
}: {
  cloudCover: number
  cloudOpacity: number
  tone: CloudTintTone
  prefersReducedMotion: boolean
}): React.JSX.Element {
  const banks = useMemo(
    () =>
      CLOUD_CLUMP_SPECS.filter((b) => cloudCover >= b.minCover).map((bank) => ({
        ...bank,
        spriteBg: buildSculptedCloudSprite(bank.shapeIndex, bank.seed, tone)
      })),
    [cloudCover, tone]
  )
  const containerStyle = useMemo<React.CSSProperties>(
    () => ({ opacity: cloudOpacity }),
    [cloudOpacity]
  )

  return (
    <Box
      aria-hidden="true"
      sx={prefersReducedMotion ? CLOUD_BANKS_STATIC_SX : CLOUD_BANKS_ANIMATED_SX}
      style={containerStyle}
    >
      {banks.map((bank) => (
        <div
          key={bank.id}
          style={{
            position: 'absolute',
            top: bank.top,
            left: 0,
            width: bank.width,
            height: bank.height,
            willChange: prefersReducedMotion ? 'auto' : 'transform',
            animation: prefersReducedMotion
              ? 'none'
              : `phiHomeCloudDrift ${bank.driftDurationSec}s linear ${bank.driftDelaySec}s infinite`
          }}
        >
          <div
            style={{
              width: '100%',
              height: '100%',
              backgroundImage: bank.spriteBg,
              backgroundRepeat: 'no-repeat',
              backgroundSize: '100% 100%',
              willChange: prefersReducedMotion ? 'auto' : 'transform, opacity',
              animation: prefersReducedMotion
                ? 'none'
                : `phiHomeCloudGather ${bank.morphDurationSec}s ease-in-out ${bank.morphDelaySec}s infinite`
            }}
          />
        </div>
      ))}
    </Box>
  )
})

/**
 * Broad, diffuse atmospheric mist built from seamlessly stitched low-frequency SVG
 * fractalNoise sheets scrolling in parallax — enveloping and soft, distinct from clouds.
 */
export const FogMistOverlay = memo(function FogMistOverlay({
  darkTheme,
  prefersReducedMotion
}: {
  darkTheme: boolean
  prefersReducedMotion: boolean
}): React.JSX.Element {
  const strata = useMemo(
    () =>
      FOG_MIST_STRATA.map((layer) => ({
        ...layer,
        bg: buildDiffuseFogSheetBg(layer.seed, layer.freqX, layer.freqY, darkTheme)
      })),
    [darkTheme]
  )

  return (
    <Box aria-hidden="true" sx={FOG_OVERLAY_SX}>
      <div style={darkTheme ? FOG_VEIL_DARK_STYLE : FOG_VEIL_LIGHT_STYLE} />
      {strata.map((layer) => {
        const mask = layer.groundHugging ? FOG_LAYER_MASK_GROUND : FOG_LAYER_MASK_MID
        return (
          <div
            key={layer.id}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: layer.top,
              bottom: layer.bottom,
              height: layer.height,
              overflow: 'hidden',
              WebkitMaskImage: mask,
              maskImage: mask
            }}
          >
            <div
              style={{
                position: 'absolute',
                inset: 0,
                width: '200%',
                opacity: darkTheme ? layer.darkOpacity : layer.lightOpacity,
                backgroundImage: layer.bg,
                backgroundRepeat: 'repeat-x',
                backgroundSize: '50% 100%',
                willChange: prefersReducedMotion ? 'auto' : 'transform',
                animation: prefersReducedMotion
                  ? 'none'
                  : `phiHomeFogScroll ${layer.durationSec}s linear ${layer.delaySec}s infinite`
              }}
            />
          </div>
        )
      })}
    </Box>
  )
})
