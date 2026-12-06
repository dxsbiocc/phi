import type { BrowserWindowConstructorOptions } from 'electron'
import { PHI_MARK_PATH } from '../shared/phiMark'
import {
  DEFAULT_THEME_MODE,
  DEFAULT_THEME_PALETTE,
  normalizeThemeMode,
  normalizeThemePaletteId,
  themePaletteTokens,
  type ThemeMode,
  type ThemePaletteId
} from '../shared/themePaletteTypes'
import { DEFAULT_UI_LANGUAGE, normalizeUiLanguage, type UiLanguage } from '../shared/uiLanguage'

export interface StartupSplashAppearance {
  palette?: ThemePaletteId
  mode?: ThemeMode
}

const FADE_OPACITIES = [0.32, 0] as const
const FADE_STEP_MS = 22
export const STARTUP_SPLASH_DRAW_MS = 1_900
export const STARTUP_SPLASH_FINISH_MS = 190
const PHI_PATH = PHI_MARK_PATH
const splashShownAt = new WeakMap<StartupSplashWindow, number>()

export interface StartupSplashWindow {
  isDestroyed: () => boolean
  once: (event: 'ready-to-show', listener: () => void) => unknown
  loadURL: (url: string) => Promise<unknown>
  show: () => void
  hide?: () => void
  close: () => void
  setOpacity?: (opacity: number) => void
  webContents?: {
    executeJavaScript: (code: string) => Promise<unknown>
  }
}

export interface StartupMainWindow {
  isDestroyed: () => boolean
  isVisible?: () => boolean
  show: () => void
  focus?: () => void
}

type StartupSplashFactory = (options: BrowserWindowConstructorOptions) => StartupSplashWindow

type Schedule = (callback: () => void, delayMs: number) => unknown

function safeIconDataUrl(value: string): string {
  return /^data:image\/png;base64,[a-zA-Z0-9+/=]+$/.test(value) ? value : ''
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '')
  const value = Number.parseInt(clean, 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

function mixHex(hexA: string, hexB: string, weightB: number): string {
  const [r1, g1, b1] = hexToRgb(hexA)
  const [r2, g2, b2] = hexToRgb(hexB)
  const w1 = 1 - weightB
  const toHex = (channel: number): string =>
    Math.round(Math.max(0, Math.min(255, channel)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase()
  return `#${toHex(r1 * w1 + r2 * weightB)}${toHex(g1 * w1 + g2 * weightB)}${toHex(b1 * w1 + b2 * weightB)}`
}

function hexRgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex)
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`
}

interface SplashThemeVars {
  light: {
    surface: string
    surfaceEnd: string
    primary: string
    halo: string
    water: string
    waterEnd: string
    washMint: string
    washGreen: string
    washCyan: string
    washDeep: string
    ambientA: string
    ambientB: string
    shadowFlood: string
    dropShadow: string
  }
  dark: {
    surface: string
    surfaceEnd: string
    halo: string
    water: string
    waterEnd: string
    washMint: string
    washGreen: string
    washCyan: string
    washDeep: string
  }
}

function splashThemeVars(paletteId: ThemePaletteId): SplashThemeVars {
  if (paletteId === 'minimal') {
    return {
      light: {
        surface: 'rgba(252, 253, 253, 0.90)',
        surfaceEnd: 'rgba(244, 246, 248, 0.86)',
        primary: '#00A76F',
        halo: 'rgba(0, 167, 111, 0.20)',
        water: '#F8FCFA',
        waterEnd: '#E8F6F1',
        washMint: '#C8FAD6',
        washGreen: '#00A76F',
        washCyan: '#61F3F3',
        washDeep: '#007867',
        ambientA: 'rgba(200, 250, 214, 0.38)',
        ambientB: 'rgba(97, 243, 243, 0.16)',
        shadowFlood: '#004B50',
        dropShadow: 'rgba(0, 75, 80, 0.26)'
      },
      dark: {
        surface: 'rgba(13, 18, 24, 0.92)',
        surfaceEnd: 'rgba(20, 26, 33, 0.88)',
        halo: 'rgba(0, 167, 111, 0.24)',
        water: '#10211F',
        waterEnd: '#0B1717',
        washMint: '#7BE7A8',
        washGreen: '#00B878',
        washCyan: '#3AD6D6',
        washDeep: '#006C60'
      }
    }
  }
  const tokens = themePaletteTokens(paletteId)
  const washMintLight = mixHex('#FFFFFF', tokens.primary, 0.32)
  const shadowFlood = mixHex(tokens.primary, '#000000', 0.45)
  return {
    light: {
      surface: hexRgba(mixHex('#FFFFFF', tokens.primary, 0.02), 0.9),
      surfaceEnd: hexRgba(mixHex('#F4F6F8', tokens.primary, 0.04), 0.86),
      primary: tokens.primary,
      halo: hexRgba(tokens.primary, 0.2),
      water: mixHex('#FFFFFF', tokens.primary, 0.05),
      waterEnd: mixHex('#FFFFFF', tokens.primary, 0.14),
      washMint: washMintLight,
      washGreen: tokens.primary,
      washCyan: tokens.secondary,
      washDeep: mixHex(tokens.primary, '#000000', 0.28),
      ambientA: hexRgba(washMintLight, 0.38),
      ambientB: hexRgba(tokens.secondary, 0.18),
      shadowFlood,
      dropShadow: hexRgba(shadowFlood, 0.26)
    },
    dark: {
      surface: hexRgba(tokens.darkBackground, 0.92),
      surfaceEnd: hexRgba(tokens.darkPaper, 0.88),
      halo: hexRgba(tokens.primary, 0.24),
      water: mixHex(tokens.darkPaper, tokens.primary, 0.14),
      waterEnd: tokens.darkBackground,
      washMint: mixHex(tokens.primary, '#FFFFFF', 0.36),
      washGreen: tokens.primary,
      washCyan: tokens.secondary,
      washDeep: mixHex(tokens.primary, '#000000', 0.35)
    }
  }
}

export function startupSplashHtml(
  iconDataUrl: string,
  language: UiLanguage = DEFAULT_UI_LANGUAGE,
  appearance: StartupSplashAppearance = {}
): string {
  const icon = safeIconDataUrl(iconDataUrl)
  const selectedLanguage = normalizeUiLanguage(language)
  const selectedPalette = normalizeThemePaletteId(appearance.palette, DEFAULT_THEME_PALETTE)
  const selectedMode = normalizeThemeMode(appearance.mode, DEFAULT_THEME_MODE)
  const vars = splashThemeVars(selectedPalette)
  const lightBlock = `
        --surface: ${vars.light.surface};
        --surface-end: ${vars.light.surfaceEnd};
        --text: #1C252E;
        --muted: #637381;
        --primary: ${vars.light.primary};
        --halo: ${vars.light.halo};
        --water: ${vars.light.water};
        --water-end: ${vars.light.waterEnd};
        --wash-mint: ${vars.light.washMint};
        --wash-green: ${vars.light.washGreen};
        --wash-cyan: ${vars.light.washCyan};
        --wash-deep: ${vars.light.washDeep};
        --ambient-a: ${vars.light.ambientA};
        --ambient-b: ${vars.light.ambientB};
        --drop-shadow: ${vars.light.dropShadow};
        --border: rgba(145, 158, 171, 0.30);
        --highlight: rgba(255, 255, 255, 0.84);
        --shadow: rgba(28, 37, 46, 0.18);`
  const darkOverrides = `
          --surface: ${vars.dark.surface};
          --surface-end: ${vars.dark.surfaceEnd};
          --text: #FFFFFF;
          --muted: #919EAB;
          --halo: ${vars.dark.halo};
          --water: ${vars.dark.water};
          --water-end: ${vars.dark.waterEnd};
          --wash-mint: ${vars.dark.washMint};
          --wash-green: ${vars.dark.washGreen};
          --wash-cyan: ${vars.dark.washCyan};
          --wash-deep: ${vars.dark.washDeep};
          --border: rgba(255, 255, 255, 0.13);
          --highlight: rgba(255, 255, 255, 0.11);
          --shadow: rgba(0, 0, 0, 0.42);`
  const colorScheme =
    selectedMode === 'dark' ? 'dark' : selectedMode === 'light' ? 'light' : 'light dark'
  const themeCss =
    selectedMode === 'dark'
      ? `:root {\n        color-scheme: ${colorScheme};${lightBlock}${darkOverrides}\n      }`
      : selectedMode === 'light'
        ? `:root {\n        color-scheme: ${colorScheme};${lightBlock}\n      }`
        : `:root {\n        color-scheme: ${colorScheme};${lightBlock}\n      }\n      @media (prefers-color-scheme: dark) {\n        :root {${darkOverrides}\n        }\n      }`
  const copy =
    selectedLanguage === 'zh-CN'
      ? {
          status: 'Phi 正在启动，正在准备本地工作台',
          title: '正在启动 Phi',
          detail: '正在准备本地工作台…'
        }
      : {
          status: 'Phi is starting and preparing the local workspace',
          title: 'Starting Phi',
          detail: 'Preparing the local workspace…'
        }
  return `<!doctype html>
<html lang="${selectedLanguage}" data-phi-palette="${selectedPalette}" data-phi-theme-mode="${selectedMode}">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'" />
    <style>
      ${themeCss}
      * { box-sizing: border-box; }
      html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; }
      body {
        position: relative;
        display: grid;
        place-items: center;
        color: var(--text);
        background:
          linear-gradient(145deg, var(--highlight), transparent 34%),
          radial-gradient(circle at 50% 38%, var(--halo), transparent 48%),
          linear-gradient(160deg, var(--surface), var(--surface-end));
        border: 1px solid var(--border);
        border-radius: 14px;
        box-shadow:
          inset 0 1px 0 var(--highlight),
          inset 0 -1px 0 rgba(0, 0, 0, 0.06),
          0 24px 64px var(--shadow);
        backdrop-filter: blur(24px) saturate(1.18);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        user-select: none;
        -webkit-app-region: drag;
      }
      body::before {
        content: "";
        position: absolute;
        inset: -24%;
        z-index: -1;
        background:
          radial-gradient(circle at 30% 22%, var(--ambient-a), transparent 30%),
          radial-gradient(circle at 72% 24%, var(--ambient-b), transparent 28%),
          radial-gradient(circle at 55% 82%, var(--halo), transparent 36%);
        filter: blur(28px);
      }
      main { display: flex; flex-direction: column; align-items: center; gap: 16px; text-align: center; }
      .icon {
        width: 112px;
        height: 112px;
        display: grid;
        place-items: center;
        filter: drop-shadow(0 18px 24px var(--drop-shadow));
      }
      .water-icon, .icon-fallback { width: 112px; height: 112px; display: block; }
      .icon-fallback { display: none; }
      .water-surface {
        transform-origin: center;
        animation: waterBreath 4.6s ease-in-out infinite alternate;
      }
      .wash-reveal, .wet-trail, .phi-stroke {
        fill: none;
        stroke-dasharray: 1;
        stroke-dashoffset: 1;
        stroke-linecap: round;
        stroke-linejoin: round;
        animation: tracePhi 1.9s cubic-bezier(0.22, 0.78, 0.24, 1) forwards;
      }
      .wash-reveal { stroke: #FFFFFF; stroke-width: 188; }
      .wet-trail { stroke: url(#splashInk); stroke-width: 116; opacity: 0.68; }
      .phi-stroke { stroke: #FFFFFF; stroke-width: 42; }
      .bloom {
        opacity: 0;
        transform-box: fill-box;
        transform-origin: center;
        animation: watercolorBloom 1.9s cubic-bezier(0.12, 0.72, 0.18, 1) var(--delay) forwards;
      }
      .global-bloom {
        opacity: 0;
        transform-box: fill-box;
        transform-origin: center;
      }
      .settled-wash {
        opacity: 0;
      }
      html.is-finishing .global-bloom {
        animation: globalWatercolorBloom 180ms cubic-bezier(0.12, 0.72, 0.18, 1) forwards;
      }
      html.is-finishing .settled-wash {
        animation: settleWash 150ms ease-out 30ms forwards;
      }
      h1, p { margin: 0; }
      h1 { font-size: 16px; font-weight: 650; letter-spacing: 0.01em; }
      p { color: var(--muted); font-size: 13px; }
      .dots { height: 8px; display: flex; align-items: center; gap: 5px; }
      .dots span {
        width: 4px;
        height: 4px;
        border-radius: 999px;
        background: var(--primary);
        animation: dot 1.2s ease-in-out infinite;
      }
      .dots span:nth-child(2) { animation-delay: 120ms; }
      .dots span:nth-child(3) { animation-delay: 240ms; }
      @keyframes tracePhi {
        0% { opacity: 0.24; stroke-dashoffset: 1; }
        100% { opacity: 1; stroke-dashoffset: 0; }
      }
      @keyframes watercolorBloom {
        0%, 12% { opacity: 0; transform: scale(0.14); }
        56% { opacity: 0.84; transform: scale(0.96); }
        100% { opacity: 0.52; transform: scale(1.3); }
      }
      @keyframes globalWatercolorBloom {
        0% { opacity: 0; transform: scale(0.08); }
        34% { opacity: 0.48; transform: scale(0.54); }
        72% { opacity: 0.78; transform: scale(1.12); }
        100% { opacity: 0.74; transform: scale(1.52); }
      }
      @keyframes settleWash {
        from { opacity: 0; }
        to { opacity: 0.32; }
      }
      @keyframes waterBreath {
        from { transform: scale(1.01) translate3d(-1px, 1px, 0); }
        to { transform: scale(1.045) translate3d(2px, -2px, 0); }
      }
      @keyframes dot {
        0%, 60%, 100% { opacity: 0.32; transform: translateY(0); }
        30% { opacity: 1; transform: translateY(-3px); }
      }
      @media (prefers-reduced-motion: reduce) {
        .water-surface, .wash-reveal, .wet-trail, .phi-stroke, .bloom, .global-bloom, .settled-wash, .dots span { animation: none; }
        .wash-reveal, .wet-trail, .phi-stroke { stroke-dashoffset: 0; }
        .bloom { opacity: 0.64; transform: scale(1.28); }
        .global-bloom { opacity: 0.74; transform: scale(1.52); }
        .settled-wash { opacity: 0.32; }
        .icon.has-fallback .water-icon { display: none; }
        .icon.has-fallback .icon-fallback { display: block; }
        .dots span { opacity: 0.7; }
      }
    </style>
  </head>
  <body>
    <main role="status" aria-live="polite" aria-label="${copy.status}">
      <div class="icon${icon ? ' has-fallback' : ''}" aria-hidden="true">
        <svg class="water-icon" viewBox="0 0 512 512" focusable="false">
          <defs>
            <linearGradient id="splashWater" x1="86" y1="62" x2="420" y2="456" gradientUnits="userSpaceOnUse">
              <stop offset="0" style="stop-color:var(--water)" />
              <stop offset="1" style="stop-color:var(--water-end)" />
            </linearGradient>
            <linearGradient id="splashInk" x1="116" y1="112" x2="386" y2="390" gradientUnits="userSpaceOnUse">
              <stop offset="0" style="stop-color:var(--wash-mint)" />
              <stop offset="0.46" style="stop-color:var(--wash-cyan)" />
              <stop offset="0.72" style="stop-color:var(--wash-green)" />
              <stop offset="1" style="stop-color:var(--wash-deep)" />
            </linearGradient>
            <clipPath id="splashShape"><rect width="512" height="512" rx="114" /></clipPath>
            <filter id="splashShadow" x="-24%" y="-24%" width="148%" height="160%">
              <feDropShadow dx="0" dy="16" stdDeviation="15" flood-color="${vars.light.shadowFlood}" flood-opacity="0.28" />
            </filter>
            <filter id="watercolorPigment" x="-45%" y="-45%" width="190%" height="190%" color-interpolation-filters="sRGB">
              <feGaussianBlur stdDeviation="18" result="softPigment" />
              <feTurbulence type="fractalNoise" baseFrequency="0.012 0.026" numOctaves="3" seed="17" result="flow" />
              <feDisplacementMap in="softPigment" in2="flow" scale="34" xChannelSelector="R" yChannelSelector="B" />
            </filter>
            <filter id="wetPaper" x="-12%" y="-12%" width="124%" height="124%">
              <feTurbulence type="fractalNoise" baseFrequency="0.022 0.032" numOctaves="2" seed="9" result="paperGrain" />
              <feColorMatrix in="paperGrain" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0.08 0" result="softGrain" />
              <feBlend in="SourceGraphic" in2="softGrain" mode="soft-light" />
            </filter>
            <filter id="revealBlur" x="-45%" y="-45%" width="190%" height="190%">
              <feGaussianBlur stdDeviation="24" />
            </filter>
            <mask id="pigmentReveal" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
              <rect width="512" height="512" fill="#000000" />
              <path class="wash-reveal" pathLength="1" d="${PHI_PATH}" filter="url(#revealBlur)" />
            </mask>
          </defs>
          <g transform="translate(46 46) scale(0.82)" filter="url(#splashShadow)">
            <rect width="512" height="512" rx="114" fill="var(--wash-deep)" />
            <g clip-path="url(#splashShape)" filter="url(#wetPaper)">
              <g class="water-surface">
                <rect width="512" height="512" fill="url(#splashWater)" />
                <ellipse cx="116" cy="94" rx="210" ry="176" fill="var(--highlight)" opacity="0.34" />
              </g>
              <circle class="global-bloom" cx="256" cy="258" r="252" fill="url(#splashInk)" filter="url(#watercolorPigment)" />
              <rect class="settled-wash" width="512" height="512" fill="url(#splashInk)" />
              <g mask="url(#pigmentReveal)">
                <rect width="512" height="512" fill="url(#splashInk)" opacity="0.52" />
                <g filter="url(#watercolorPigment)">
                  <circle class="bloom" style="--delay:80ms" cx="154" cy="176" r="116" fill="var(--wash-mint)" />
                  <circle class="bloom" style="--delay:180ms" cx="158" cy="292" r="124" fill="var(--wash-green)" />
                  <circle class="bloom" style="--delay:280ms" cx="296" cy="326" r="138" fill="var(--wash-cyan)" />
                  <circle class="bloom" style="--delay:380ms" cx="374" cy="206" r="132" fill="var(--wash-deep)" />
                  <circle class="bloom" style="--delay:480ms" cx="270" cy="154" r="112" fill="var(--wash-mint)" />
                  <circle class="bloom" style="--delay:600ms" cx="244" cy="388" r="118" fill="var(--wash-green)" />
                </g>
              </g>
              <path class="wet-trail" pathLength="1" d="${PHI_PATH}" filter="url(#watercolorPigment)" />
              <path class="phi-stroke" pathLength="1" d="${PHI_PATH}" />
            </g>
          </g>
        </svg>
        ${icon ? `<img class="icon-fallback" src="${icon}" alt="" />` : ''}
      </div>
      <h1>${copy.title}</h1>
      <p>${copy.detail}</p>
      <div class="dots" aria-hidden="true"><span></span><span></span><span></span></div>
    </main>
  </body>
</html>`
}

export async function createStartupSplashWindow(
  createWindow: StartupSplashFactory,
  iconDataUrl: string,
  now: () => number = Date.now,
  language: UiLanguage = DEFAULT_UI_LANGUAGE,
  isQuitting: () => boolean = () => false,
  appearance: StartupSplashAppearance = {}
): Promise<StartupSplashWindow | null> {
  if (isQuitting()) return null
  const window = createWindow({
    width: 360,
    height: 300,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: true,
    center: true,
    backgroundColor: '#00000000',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false
    }
  })
  let shown = false
  const show = (): void => {
    if (isQuitting() || shown || window.isDestroyed()) return
    shown = true
    splashShownAt.set(window, now())
    window.show()
  }
  window.once('ready-to-show', show)

  try {
    const html = startupSplashHtml(iconDataUrl, language, appearance)
    await window.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`)
    show()
    return window
  } catch {
    if (!window.isDestroyed()) window.close()
    return null
  }
}

export function dismissStartupSplashWindow(
  splash: StartupSplashWindow | null,
  mainWindow: StartupMainWindow,
  schedule: Schedule = (callback, delayMs) => setTimeout(callback, delayMs),
  now: () => number = Date.now,
  isQuitting: () => boolean = () => false
): void {
  const revealMain = (): void => {
    if (isQuitting() || mainWindow.isDestroyed()) return
    if (mainWindow.isVisible?.() !== true) mainWindow.show()
    mainWindow.focus?.()
  }
  if (!splash || splash.isDestroyed()) {
    revealMain()
    return
  }

  const fadeAndReveal = (): void => {
    const closeSplash = (): void => {
      try {
        splash.hide?.()
      } catch {
        // Closing still removes a splash that cannot be hidden explicitly.
      }
      splash.close()
      revealMain()
    }
    let index = 0
    const step = (): void => {
      if (isQuitting()) return
      if (splash.isDestroyed()) {
        revealMain()
        return
      }
      const opacity = FADE_OPACITIES[index]
      if (opacity === undefined) {
        closeSplash()
        return
      }
      try {
        splash.setOpacity?.(opacity)
      } catch {
        closeSplash()
        return
      }
      index += 1
      schedule(step, FADE_STEP_MS)
    }
    step()
  }

  const beginFinish = (): void => {
    if (isQuitting()) return
    try {
      const finishAnimation = splash.webContents?.executeJavaScript(
        "document.documentElement.classList.add('is-finishing')"
      )
      void finishAnimation?.catch(() => undefined)
    } catch {
      // The timed fallback still closes the splash if its renderer is unavailable.
    }
    schedule(fadeAndReveal, STARTUP_SPLASH_FINISH_MS)
  }

  const shownAt = splashShownAt.get(splash)
  const remainingDrawMs =
    shownAt === undefined ? 0 : Math.max(0, STARTUP_SPLASH_DRAW_MS - (now() - shownAt))
  const finishLeadDelayMs = Math.max(0, remainingDrawMs - STARTUP_SPLASH_FINISH_MS)
  if (finishLeadDelayMs > 0) schedule(beginFinish, finishLeadDelayMs)
  else beginFinish()
}
