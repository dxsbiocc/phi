import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { isRecord } from '../../shared/guards'
import { PHI_MARK_PATH } from '../../shared/phiMark'
import {
  DEFAULT_THEME_MODE,
  DEFAULT_THEME_PALETTE,
  normalizeThemeMode,
  normalizeThemePaletteId,
  themePaletteTokens,
  type ThemeMode,
  type ThemePaletteId
} from '../../shared/themePaletteTypes'
import {
  DEFAULT_UI_LANGUAGE,
  isUiLanguage,
  normalizeUiLanguage,
  type UiLanguage
} from '../../shared/uiLanguage'
import { getAppSettingsPath, readAppUiLanguage } from './app-settings'
import { getPhiAgentDir } from './runtime-paths'

export type PhiOAuthCallbackState =
  { ok: true; code?: string; state?: string } | { ok?: false; error?: string; canceled?: true }

export interface PhiOAuthCallbackRenderOptions {
  language?: UiLanguage
  palette?: ThemePaletteId
  mode?: ThemeMode
}

const AUTO_CLOSE_SCRIPT = 'try{window.close()}catch{}'
const AUTO_CLOSE_SCRIPT_SHA256 = createHash('sha256')
  .update(AUTO_CLOSE_SCRIPT, 'utf8')
  .digest('base64')

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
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

/**
 * Parse an HTTP `Accept-Language` header according to RFC 9110 quality weights,
 * mapping Chinese variants to `zh-CN` and other explicit tags to `en`.
 */
export function languageFromAcceptLanguage(
  header: string | null | undefined
): UiLanguage | undefined {
  if (typeof header !== 'string' || !header.trim()) return undefined
  const candidates = header
    .split(',')
    .map((part, index) => {
      const [rawTag, ...params] = part.trim().split(';')
      const tag = rawTag.trim().toLowerCase()
      if (!tag || tag === '*') return null
      let q = 1
      for (const param of params) {
        const [k, v] = param.trim().split('=')
        if (k?.trim().toLowerCase() === 'q') {
          const parsed = Number.parseFloat(v ?? '')
          if (!Number.isNaN(parsed)) q = parsed
        }
      }
      return q > 0 ? { tag, q, index } : null
    })
    .filter((item): item is { tag: string; q: number; index: number } => item !== null)
    .sort((a, b) => b.q - a.q || a.index - b.index)

  if (candidates.length === 0) return undefined
  return candidates[0].tag === 'zh' || candidates[0].tag.startsWith('zh-') ? 'zh-CN' : 'en'
}

function readSavedAppearanceRaw(agentDir: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(getAppSettingsPath(agentDir), 'utf8')) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function resolvePhiOAuthCallbackOptions(
  req?: Request,
  agentDir = getPhiAgentDir()
): Required<PhiOAuthCallbackRenderOptions> {
  const raw = readSavedAppearanceRaw(agentDir)
  const language: UiLanguage = isUiLanguage(raw.uiLanguage)
    ? raw.uiLanguage
    : (languageFromAcceptLanguage(req?.headers.get('accept-language')) ??
      readAppUiLanguage(DEFAULT_UI_LANGUAGE, agentDir))

  return {
    language,
    palette: normalizeThemePaletteId(raw.themePalette, DEFAULT_THEME_PALETTE),
    mode: normalizeThemeMode(raw.themeMode, DEFAULT_THEME_MODE)
  }
}

type CallbackOutcomeKind = 'success' | 'canceled' | 'error'

interface LocalizedCallbackCopy {
  pageTitle: string
  badge: string
  heading: string
  body: string
  detail?: string
  productLabel: string
  footerHint: string
}

function localizeErrorDetail(
  rawError: string | undefined,
  language: UiLanguage
): string | undefined {
  const trimmed = typeof rawError === 'string' ? rawError.trim() : ''
  if (!trimmed) return undefined
  if (language !== 'zh-CN') return trimmed

  if (trimmed === 'Missing authorization code') {
    return '未收到授权码（Missing authorization code）'
  }
  if (trimmed === 'State mismatch - possible CSRF attack') {
    return '安全校验状态码不匹配（State mismatch），请返回 Phi 重新发起登录'
  }
  if (trimmed.startsWith('Authorization failed: ')) {
    const reason = trimmed.slice('Authorization failed: '.length).trim()
    return reason ? `授权服务返回错误：${reason}` : '授权服务返回错误'
  }
  return trimmed
}

const ZH_COPY: Record<CallbackOutcomeKind, Omit<LocalizedCallbackCopy, 'detail'>> = {
  success: {
    pageTitle: 'Phi · 登录授权成功',
    badge: '已连接',
    heading: '登录授权成功',
    body: '账号凭证已安全同步至 Phi 桌面端。应用窗口将自动切回前台，你现在可以直接关闭此浏览器标签页。',
    productLabel: 'Phi 桌面工作台',
    footerHint: '可随时关闭此标签页'
  },
  canceled: {
    pageTitle: 'Phi · 已取消授权',
    badge: '已取消',
    heading: '已取消登录授权',
    body: '本次登录授权未完成，未保存任何账号凭证。如需继续连接，请返回 Phi 重新发起授权。',
    productLabel: 'Phi 桌面工作台',
    footerHint: '请返回应用重新发起'
  },
  error: {
    pageTitle: 'Phi · 登录授权未完成',
    badge: '授权失败',
    heading: '登录授权未完成',
    body: 'Phi 未能完成此次登录授权校验，请返回桌面端重试。',
    productLabel: 'Phi 桌面工作台',
    footerHint: '请返回应用重试'
  }
}

const EN_COPY: Record<CallbackOutcomeKind, Omit<LocalizedCallbackCopy, 'detail'>> = {
  success: {
    pageTitle: 'Phi · Authorization successful',
    badge: 'Connected',
    heading: 'Authorization successful',
    body: 'Your credentials have been securely connected to Phi. The desktop app will return to the foreground automatically — you can close this browser tab now.',
    productLabel: 'Phi Desktop Workbench',
    footerHint: 'Safe to close this tab'
  },
  canceled: {
    pageTitle: 'Phi · Sign-in canceled',
    badge: 'Canceled',
    heading: 'Sign-in canceled',
    body: 'Authorization was canceled before completion and no credentials were saved. Return to Phi whenever you are ready to try again.',
    productLabel: 'Phi Desktop Workbench',
    footerHint: 'Return to Phi to retry'
  },
  error: {
    pageTitle: 'Phi · Authorization failed',
    badge: 'Failed',
    heading: 'Authorization failed',
    body: 'Phi could not complete this sign-in request. Return to the desktop app and try again.',
    productLabel: 'Phi Desktop Workbench',
    footerHint: 'Return to Phi to retry'
  }
}

function resolveCallbackCopy(
  kind: CallbackOutcomeKind,
  rawError: string | undefined,
  language: UiLanguage
): LocalizedCallbackCopy {
  const base = (language === 'zh-CN' ? ZH_COPY : EN_COPY)[kind]
  if (kind !== 'error') return base
  return {
    ...base,
    detail: localizeErrorDetail(rawError, language)
  }
}

function buildThemeCss(
  paletteId: ThemePaletteId,
  mode: ThemeMode,
  kind: CallbackOutcomeKind
): string {
  const tokens = themePaletteTokens(paletteId)
  const washMint = paletteId === 'minimal' ? '#C8FAD6' : mixHex('#FFFFFF', tokens.primary, 0.34)
  const washCyan = paletteId === 'minimal' ? '#61F3F3' : tokens.secondary
  const washDeep = paletteId === 'minimal' ? '#007867' : mixHex(tokens.primary, '#000000', 0.28)
  const accentHex =
    kind === 'success' ? tokens.primary : kind === 'canceled' ? tokens.warning : tokens.error
  const lightFgWeight = kind === 'canceled' ? 0.36 : 0.23

  const lightVars = `
        --bg: #F6F8FA;
        --card-bg: rgba(255, 255, 255, 0.92);
        --card-border: rgba(145, 158, 171, 0.22);
        --card-highlight: rgba(255, 255, 255, 0.95);
        --card-shadow: 0 20px 48px -12px rgba(28, 37, 46, 0.1), 0 4px 14px -2px rgba(28, 37, 46, 0.05);
        --text: #1C252E;
        --muted: #637381;
        --subtle: #919EAB;
        --divider: rgba(145, 158, 171, 0.16);
        --tag-bg: rgba(145, 158, 171, 0.1);
        --tag-border: rgba(145, 158, 171, 0.18);
        --detail-bg: rgba(145, 158, 171, 0.08);
        --detail-border: rgba(145, 158, 171, 0.2);
        --primary: ${tokens.primary};
        --wash-mint: ${washMint};
        --wash-cyan: ${washCyan};
        --wash-deep: ${washDeep};
        --ambient-a: ${hexRgba(accentHex, 0.13)};
        --ambient-b: ${hexRgba(washCyan, 0.1)};
        --status-fg: ${mixHex(accentHex, '#000000', lightFgWeight)};
        --status-dot: ${accentHex};
        --status-bg: ${hexRgba(accentHex, 0.12)};
        --status-border: ${hexRgba(accentHex, 0.24)};`

  const darkVars = `
        --bg: ${tokens.darkBackground};
        --card-bg: ${hexRgba(tokens.darkPaper, 0.9)};
        --card-border: rgba(255, 255, 255, 0.11);
        --card-highlight: rgba(255, 255, 255, 0.07);
        --card-shadow: 0 24px 56px -12px rgba(0, 0, 0, 0.52), 0 4px 16px -2px rgba(0, 0, 0, 0.32);
        --text: #F4F6F8;
        --muted: #919EAB;
        --subtle: #637381;
        --divider: rgba(255, 255, 255, 0.09);
        --tag-bg: rgba(255, 255, 255, 0.06);
        --tag-border: rgba(255, 255, 255, 0.11);
        --detail-bg: rgba(0, 0, 0, 0.26);
        --detail-border: rgba(255, 255, 255, 0.11);
        --ambient-a: ${hexRgba(accentHex, 0.18)};
        --ambient-b: ${hexRgba(washCyan, 0.11)};
        --status-fg: ${mixHex(accentHex, '#FFFFFF', 0.34)};
        --status-dot: ${mixHex(accentHex, '#FFFFFF', 0.14)};
        --status-bg: ${hexRgba(accentHex, 0.16)};
        --status-border: ${hexRgba(accentHex, 0.3)};`

  if (mode === 'dark') return `:root { color-scheme: dark;${lightVars}${darkVars} }`
  if (mode === 'light') return `:root { color-scheme: light;${lightVars} }`
  return `:root { color-scheme: light dark;${lightVars} }\n      @media (prefers-color-scheme: dark) { :root {${darkVars} } }`
}

const CALLBACK_LAYOUT_CSS = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body { height: 100%; }
      body {
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
        background-color: var(--bg);
        color: var(--text);
        font-family: "DM Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
        -webkit-font-smoothing: antialiased;
        position: relative;
        overflow: hidden;
      }
      .ambient {
        position: fixed;
        inset: 0;
        pointer-events: none;
        background:
          radial-gradient(540px 360px at 38% 34%, var(--ambient-a), transparent 70%),
          radial-gradient(480px 340px at 64% 66%, var(--ambient-b), transparent 72%);
      }
      .card {
        position: relative;
        width: 100%;
        max-width: 436px;
        padding: 30px 32px 24px;
        border-radius: 20px;
        background: var(--card-bg);
        border: 1px solid var(--card-border);
        box-shadow: inset 0 1px 0 var(--card-highlight), var(--card-shadow);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        animation: card-enter 260ms cubic-bezier(0.16, 1, 0.3, 1) both;
      }
      @keyframes card-enter {
        from { opacity: 0; transform: translateY(8px) scale(0.99); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .brand { display: inline-flex; align-items: center; gap: 10px; }
      .phi-badge {
        width: 32px;
        height: 32px;
        border-radius: 9px;
        display: block;
        flex-shrink: 0;
        box-shadow: 0 4px 10px -2px rgba(0, 75, 80, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.35);
      }
      .wordmark { font-size: 17px; font-weight: 650; letter-spacing: -0.02em; color: var(--text); }
      .protocol-tag {
        font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
        font-size: 11.5px;
        font-weight: 500;
        letter-spacing: 0.02em;
        color: var(--muted);
        background: var(--tag-bg);
        border: 1px solid var(--tag-border);
        padding: 3px 8px;
        border-radius: 6px;
      }
      .status-pill {
        margin-top: 24px;
        display: inline-flex;
        align-items: center;
        gap: 7px;
        padding: 4px 11px;
        border-radius: 999px;
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1.4;
        color: var(--status-fg);
        background: var(--status-bg);
        border: 1px solid var(--status-border);
      }
      .status-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--status-dot);
        box-shadow: 0 0 0 3px var(--status-bg);
      }
      h1 {
        margin-top: 14px;
        font-size: 22px;
        font-weight: 650;
        line-height: 1.3;
        letter-spacing: -0.025em;
        color: var(--text);
      }
      .description { margin-top: 9px; font-size: 14.25px; line-height: 1.65; color: var(--muted); }
      .detail {
        margin-top: 14px;
        padding: 10px 12px;
        border-radius: 10px;
        background: var(--detail-bg);
        border: 1px solid var(--detail-border);
        font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
        font-size: 12.5px;
        line-height: 1.55;
        color: var(--text);
        word-break: break-word;
      }
      .footer {
        margin-top: 24px;
        padding-top: 15px;
        border-top: 1px solid var(--divider);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        font-size: 12.5px;
        color: var(--subtle);
      }
      .footer-brand { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-weight: 500; }
      .footer-icon { width: 15px; height: 15px; color: var(--status-dot); flex-shrink: 0; }
      @media (prefers-reduced-motion: reduce) { .card { animation: none; } }`

function renderBrandHeaderHtml(): string {
  return `<div class="header">
        <div class="brand">
          <svg class="phi-badge" viewBox="0 0 512 512" aria-hidden="true">
            <defs>
              <linearGradient id="phi-bg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="var(--wash-mint)" />
                <stop offset="38%" stop-color="var(--primary)" />
                <stop offset="100%" stop-color="var(--wash-deep)" />
              </linearGradient>
              <radialGradient id="phi-glow" cx="24%" cy="18%" r="68%">
                <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.46" />
                <stop offset="55%" stop-color="var(--wash-cyan)" stop-opacity="0.18" />
                <stop offset="100%" stop-color="var(--primary)" stop-opacity="0" />
              </radialGradient>
            </defs>
            <rect width="512" height="512" rx="124" fill="url(#phi-bg)" />
            <rect width="512" height="512" rx="124" fill="url(#phi-glow)" />
            <path d="${PHI_MARK_PATH}" fill="none" stroke="#FFFFFF" stroke-width="44" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="wordmark">Phi</span>
        </div>
        <span class="protocol-tag">OAuth</span>
      </div>`
}

export function renderPhiOAuthCallbackHtml(
  state: PhiOAuthCallbackState,
  options: PhiOAuthCallbackRenderOptions = {}
): string {
  const language = normalizeUiLanguage(options.language, DEFAULT_UI_LANGUAGE)
  const palette = normalizeThemePaletteId(options.palette, DEFAULT_THEME_PALETTE)
  const mode = normalizeThemeMode(options.mode, DEFAULT_THEME_MODE)
  const kind: CallbackOutcomeKind = state.ok ? 'success' : state.canceled ? 'canceled' : 'error'
  const copy = resolveCallbackCopy(kind, state.ok ? undefined : state.error, language)
  const themeCss = buildThemeCss(palette, mode, kind)
  const footerIcon =
    kind === 'success'
      ? '<path d="M5 10.5l3.2 3.2L15 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />'
      : '<circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="1.6" /><path d="M10 6.8v3.8M10 13.4h.01" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />'
  const detailBlock = copy.detail
    ? `\n      <div class="detail" role="alert">${escapeHtml(copy.detail)}</div>`
    : ''
  const closeScript = kind === 'success' ? `\n    <script>${AUTO_CLOSE_SCRIPT}</script>` : ''

  return `<!doctype html>
<html lang="${language}" data-phi-oauth-state="${kind}" data-phi-palette="${palette}" data-phi-theme-mode="${mode}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(copy.pageTitle)}</title>
    <style>
      ${themeCss}${CALLBACK_LAYOUT_CSS}
    </style>
  </head>
  <body>
    <div class="ambient" aria-hidden="true"></div>
    <main class="card" role="main">
      ${renderBrandHeaderHtml()}
      <div class="status-pill" role="status">
        <span class="status-dot" aria-hidden="true"></span>
        <span>${escapeHtml(copy.badge)}</span>
      </div>
      <h1>${escapeHtml(copy.heading)}</h1>
      <p class="description">${escapeHtml(copy.body)}</p>${detailBlock}
      <div class="footer">
        <span class="footer-brand">
          <svg class="footer-icon" viewBox="0 0 20 20" aria-hidden="true">${footerIcon}</svg>
          <span>${escapeHtml(copy.productLabel)}</span>
        </span>
        <span>${escapeHtml(copy.footerHint)}</span>
      </div>
    </main>${closeScript}
  </body>
</html>`
}

export function createPhiOAuthCallbackResponse(
  state: PhiOAuthCallbackState,
  req?: Request,
  agentDir = getPhiAgentDir()
): Response {
  const options = resolvePhiOAuthCallbackOptions(req, agentDir)
  const html = renderPhiOAuthCallbackHtml(state, options)
  const status = state.ok || state.canceled ? 200 : 500
  const csp = state.ok
    ? `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${AUTO_CLOSE_SCRIPT_SHA256}'`
    : "default-src 'none'; style-src 'unsafe-inline'"

  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp
    }
  })
}

export function createPhiOAuthCallbackRenderer(
  resolveAgentDir: () => string = () => getPhiAgentDir()
): (state: PhiOAuthCallbackState, req: Request) => Response {
  return (state, req) => createPhiOAuthCallbackResponse(state, req, resolveAgentDir())
}
