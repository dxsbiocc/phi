import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  buildMoonPhaseSvgPath,
  classifyLunarPhase,
  computeHomeCelestialState,
  evaluateCelestialArc,
  resolveCelestialPalette
} from '../src/renderer/src/features/home/lib/homeCelestial'
import {
  detectPersonaArchetype,
  getPhilosophicalPoetryPool,
  resolveHomeGreeting
} from '../src/renderer/src/features/home/lib/homeGreeting'
import {
  buildWeatherForecastPrompt,
  formatRegionalTemperature,
  resolveTemperatureUnit
} from '../src/renderer/src/features/home/lib/homeWeatherUnits'
import { HomeCelestialBackdrop } from '../src/renderer/src/features/home/components/HomeCelestialBackdrop'
import { HomeWeatherCapsule } from '../src/renderer/src/features/home/components/HomeWeatherCapsule'
import { createHomeWeatherService, mapWmoWeatherCode } from '../src/main/ipc/home-weather'

function localDate(year: number, month: number, day: number, hour: number, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0)
}

test('sun tracks smoothly from East (left) at sunrise through zenith at noon to West (right) at sunset', () => {
  const loc = {
    latitude: 34.05,
    longitude: -118.24,
    sunriseLocal: '2026-12-23T06:55',
    sunsetLocal: '2026-12-23T16:48'
  }

  const dawn = computeHomeCelestialState(localDate(2026, 12, 23, 6, 56), loc)
  const noon = computeHomeCelestialState(localDate(2026, 12, 23, 11, 51), loc)
  const dusk = computeHomeCelestialState(localDate(2026, 12, 23, 16, 47), loc)

  assert.equal(dawn.body, 'sun')
  assert.equal(dawn.skyPhase, 'dawn')
  assert.equal(noon.body, 'sun')
  assert.equal(noon.skyPhase, 'day')
  assert.equal(dusk.body, 'sun')
  assert.equal(dusk.skyPhase, 'dusk')

  assert.ok(dawn.arc.orbX < noon.arc.orbX, 'sun moves rightward from dawn to noon')
  assert.ok(noon.arc.orbX < dusk.arc.orbX, 'sun moves rightward from noon to dusk')
  assert.ok(noon.arc.orbY < dawn.arc.orbY, 'solar noon is higher than sunrise horizon')
  assert.ok(noon.arc.orbY < dusk.arc.orbY, 'solar noon is higher than sunset horizon')
  assert.ok(noon.altitude > 0.98)
})

test('moon tracks from East (left) after sunset across midnight to West (right) before sunrise', () => {
  const loc = {
    sunriseLocal: '2026-12-23T06:55',
    sunsetLocal: '2026-12-23T16:48'
  }

  const evening = computeHomeCelestialState(localDate(2026, 12, 23, 18, 0), loc)
  const midnight = computeHomeCelestialState(localDate(2026, 12, 23, 23, 52), loc)
  const preDawn = computeHomeCelestialState(localDate(2026, 12, 23, 5, 45), loc)

  assert.equal(evening.body, 'moon')
  assert.equal(midnight.body, 'moon')
  assert.equal(midnight.skyPhase, 'night')
  assert.equal(preDawn.body, 'moon')

  assert.ok(evening.arc.orbX < midnight.arc.orbX)
  assert.ok(midnight.arc.orbX < preDawn.arc.orbX)
  assert.ok(midnight.arc.orbY < evening.arc.orbY)
  assert.ok(midnight.arc.orbY < preDawn.arc.orbY)
})

test('quadratic Bezier celestial arc peaks exactly at zenithY when progress is 0.5', () => {
  const start = evaluateCelestialArc(0)
  const peak = evaluateCelestialArc(0.5)
  const end = evaluateCelestialArc(1)

  assert.equal(start.orbX, start.eastX)
  assert.equal(start.orbY, start.horizonY)
  assert.equal(peak.orbX, (peak.eastX + peak.westX) / 2)
  assert.equal(peak.orbY, peak.zenithY)
  assert.equal(end.orbX, end.westX)
  assert.equal(end.orbY, end.horizonY)
})

test('lunar phase classification and SVG terminator geometry cover synodic phases cleanly', () => {
  assert.equal(classifyLunarPhase(0), 'new_moon')
  assert.equal(classifyLunarPhase(0.12), 'waxing_crescent')
  assert.equal(classifyLunarPhase(0.25), 'first_quarter')
  assert.equal(classifyLunarPhase(0.38), 'waxing_gibbous')
  assert.equal(classifyLunarPhase(0.5), 'full_moon')
  assert.equal(classifyLunarPhase(0.62), 'waning_gibbous')
  assert.equal(classifyLunarPhase(0.75), 'last_quarter')
  assert.equal(classifyLunarPhase(0.88), 'waning_crescent')

  assert.equal(buildMoonPhaseSvgPath(10, 0), '')
  assert.match(buildMoonPhaseSvgPath(10, 0.5), /^M 0 -10 A 10 10 0 1 1 0 10/)
  assert.match(buildMoonPhaseSvgPath(10, 0.25), /^M 0 -10\.00 A 10\.00 10\.00 0 0 1 0 10\.00/)
  assert.match(buildMoonPhaseSvgPath(10, 0.75), /^M 0 -10\.00 A 10\.00 10\.00 0 0 0 0 10\.00/)
})

test('regional temperature unit selects °F for physical Fahrenheit regions and protects °C behind VPN', () => {
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'US', locale: 'zh-CN', timeZone: 'America/Los_Angeles' }),
    'F'
  )
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'BS', locale: 'en-GB', timeZone: 'America/Nassau' }),
    'F'
  )
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'PR', locale: 'es', timeZone: 'America/Puerto_Rico' }),
    'F'
  )
  // Celsius timezone (e.g. China) stays °C even when IP geolocation returns a US VPN exit node
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'US', locale: 'zh-CN', timeZone: 'Asia/Shanghai' }),
    'C'
  )
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'US', locale: 'en-US', timeZone: 'Europe/London' }),
    'C'
  )
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'CN', locale: 'en-US', timeZone: 'Asia/Shanghai' }),
    'C'
  )
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'CA', locale: 'en-US', timeZone: 'America/Toronto' }),
    'C'
  )
  assert.equal(
    resolveTemperatureUnit({ countryCode: 'JP', locale: 'en-US', timeZone: 'Asia/Tokyo' }),
    'C'
  )
  // Fallback to locale subtag when geo countryCode and timeZone are absent
  assert.equal(resolveTemperatureUnit({ locale: 'en-US', timeZone: '' }), 'F')
  assert.equal(resolveTemperatureUnit({ locale: 'zh-US', timeZone: '' }), 'F')
  assert.equal(resolveTemperatureUnit({ locale: 'zh-CN', timeZone: '' }), 'C')
  assert.equal(resolveTemperatureUnit({ locale: 'en-GB', timeZone: '' }), 'C')
  assert.equal(resolveTemperatureUnit({ locale: 'en', timeZone: '' }), 'C')

  assert.equal(formatRegionalTemperature(18.4, 'F'), '65°F')
  assert.equal(formatRegionalTemperature(18.4, 'C'), '18°C')
  assert.equal(formatRegionalTemperature(-0.2, 'C'), '0°C')
})

test('HomeCelestialBackdrop, regional °F/°C HomeWeatherCapsule, and forecast prompt integration work cleanly', () => {
  setUiLanguage('zh-CN')
  const darkTheme = createTheme({ palette: { mode: 'dark' } })
  const nightState = computeHomeCelestialState(localDate(2026, 12, 23, 22, 30), {
    sunriseLocal: '2026-12-23T06:55',
    sunsetLocal: '2026-12-23T16:48'
  })

  const backdropMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: darkTheme },
      createElement(HomeCelestialBackdrop, {
        celestial: nightState,
        condition: 'rain',
        prefersReducedMotion: false
      })
    )
  )

  assert.match(backdropMarkup, /data-phi-home-celestial="true"/)
  assert.match(backdropMarkup, /data-phi-celestial-body="moon"/)
  assert.match(backdropMarkup, /data-phi-home-starfield="true"/)
  assert.match(backdropMarkup, /phiHomeTwinkle/)
  assert.match(backdropMarkup, /data-phi-home-weather-ambient="rain"/)
  assert.match(backdropMarkup, />东</)
  assert.match(backdropMarkup, />西</)

  // US physical region -> °F + mph + clickable forecast button
  const usWeather = {
    status: 'ok' as const,
    fetchedAt: '2026-12-23T22:00:00.000Z',
    city: 'Los Angeles',
    countryCode: 'US',
    temperatureC: 18.4,
    condition: 'clear' as const,
    windSpeedKmh: 16
  }
  const usCapsuleMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: darkTheme },
      createElement(HomeWeatherCapsule, {
        celestial: nightState,
        weather: usWeather,
        timeZone: 'America/Los_Angeles',
        onAskForecast: () => undefined
      })
    )
  )
  assert.match(usCapsuleMarkup, /data-phi-home-weather-unit="F"/)
  assert.match(usCapsuleMarkup, /data-phi-home-weather-action="forecast"/)
  assert.match(usCapsuleMarkup, /65°F · 晴朗 · Los Angeles/)
  assert.match(usCapsuleMarkup, /风速 10 mph/)
  assert.match(usCapsuleMarkup, /点击查看详细天气预报/)

  const usPromptZh = buildWeatherForecastPrompt(nightState, usWeather, 'F')
  assert.match(usPromptZh, /Los Angeles/)
  assert.match(usPromptZh, /65°F/)
  assert.match(usPromptZh, /°F/)

  // CN region -> °C + km/h
  const cnWeather = {
    status: 'ok' as const,
    fetchedAt: '2026-12-23T22:00:00.000Z',
    city: 'Shanghai',
    countryCode: 'CN',
    temperatureC: 18.4,
    condition: 'clear' as const,
    windSpeedKmh: 16
  }
  const cnCapsuleMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: darkTheme },
      createElement(HomeWeatherCapsule, {
        celestial: nightState,
        weather: cnWeather,
        onAskForecast: () => undefined
      })
    )
  )
  assert.match(cnCapsuleMarkup, /data-phi-home-weather-unit="C"/)
  assert.match(cnCapsuleMarkup, /18°C · 晴朗 · Shanghai/)
  assert.match(cnCapsuleMarkup, /风速 16 km\/h/)

  try {
    setUiLanguage('en')
    const offlineEnMarkup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: darkTheme },
        createElement(HomeWeatherCapsule, {
          celestial: nightState,
          weather: { status: 'offline', fetchedAt: '2026-12-23T22:00:00.000Z' },
          locale: 'en-US',
          onAskForecast: () => undefined
        })
      )
    )
    assert.match(offlineEnMarkup, /East-to-West sky/)
    assert.match(offlineEnMarkup, /Sunrise 06:55/)
    assert.match(offlineEnMarkup, /Click to ask for detailed weather forecast/)

    const enPrompt = buildWeatherForecastPrompt(nightState, usWeather, 'F')
    assert.match(enPrompt, /Check the detailed 24-hour and 7-day weather forecast for Los Angeles/)
    assert.match(enPrompt, /use °F/)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('main-process HomeWeatherService extracts countryCode, caches for 30m, deduplicates in-flight calls, and negative-caches offline errors', async () => {
  assert.equal(mapWmoWeatherCode(0), 'clear')
  assert.equal(mapWmoWeatherCode(2), 'partly_cloudy')
  assert.equal(mapWmoWeatherCode(45), 'fog')
  assert.equal(mapWmoWeatherCode(63), 'rain')
  assert.equal(mapWmoWeatherCode(73), 'snow')
  assert.equal(mapWmoWeatherCode(95), 'thunderstorm')

  let currentTime = 1_700_000_000_000
  let fetchCount = 0
  let shouldFail = false

  const service = createHomeWeatherService({
    now: () => currentTime,
    fetchImpl: async (input) => {
      fetchCount += 1
      if (shouldFail) {
        throw new Error('network unreachable')
      }
      const url = String(input)
      if (url.includes('geojs.io')) {
        return new Response(
          JSON.stringify({
            latitude: '34.052',
            longitude: '-118.244',
            city: 'Los Angeles',
            country_code: 'us'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          current: {
            temperature_2m: 21.3,
            weather_code: 1,
            is_day: 1,
            wind_speed_10m: 11.4
          },
          daily: {
            sunrise: ['2026-12-23T06:55'],
            sunset: ['2026-12-23T16:48']
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })

  const [first, second] = await Promise.all([service.getSnapshot(), service.getSnapshot()])
  assert.equal(fetchCount, 2)
  assert.equal(first.status, 'ok')
  assert.equal(first.city, 'Los Angeles')
  assert.equal(first.countryCode, 'US')
  assert.equal(first.temperatureC, 21.3)
  assert.equal(first.condition, 'clear')
  assert.deepEqual(first, second)

  currentTime += 15 * 60_000
  const cached = await service.getSnapshot()
  assert.equal(fetchCount, 2)
  assert.equal(cached, first)

  service.clearCache()
  shouldFail = true
  const offline1 = await service.getSnapshot()
  const callsAfterOffline1 = fetchCount
  assert.equal(offline1.status, 'offline')

  currentTime += 2 * 60_000
  const offline2 = await service.getSnapshot()
  assert.equal(fetchCount, callsAfterOffline1)
  assert.equal(offline2.status, 'offline')
})

test('resolveHomeGreeting personalizes by user behavior & assistant persona, and falls back to independent Chinese/English philosophical poetry', () => {
  // 1. Persona archetype detection across Chinese & English presets
  assert.equal(detectPersonaArchetype(''), 'none')
  assert.equal(detectPersonaArchetype('# 助手风格：极简高效\n- 务实直接'), 'concise')
  assert.equal(detectPersonaArchetype('# 助手风格：严谨审稿人\n- 批判性思维'), 'reviewer')
  assert.equal(detectPersonaArchetype('# Assistant Style: Research Mentor\n- Patient'), 'mentor')
  assert.equal(detectPersonaArchetype('# 助手风格：双语学术写作'), 'academic')
  assert.equal(detectPersonaArchetype('幽默风趣一点，可以偶尔吐槽'), 'playful')
  assert.equal(detectPersonaArchetype('# My Special Companion'), 'custom')

  // 2. Fallback to language-native philosophical poetry (not translations) when no behavior or persona exists
  const zhPool = getPhilosophicalPoetryPool('zh-CN')
  const enPool = getPhilosophicalPoetryPool('en')
  assert.ok(zhPool.length >= 5)
  assert.ok(enPool.length >= 5)

  const zhPoem0 = resolveHomeGreeting({ skyPhase: 'day' }, 'clear', {
    language: 'zh-CN',
    rotationSeed: 0
  })
  const zhPoem1 = resolveHomeGreeting({ skyPhase: 'day' }, 'clear', {
    language: 'zh-CN',
    rotationSeed: 1
  })
  assert.equal(zhPoem0.source, 'poetry')
  assert.equal(zhPoem1.source, 'poetry')
  assert.notEqual(zhPoem0.title, zhPoem1.title)
  assert.match(zhPoem0.title, /行到水穷处/)

  const enPoem0 = resolveHomeGreeting({ skyPhase: 'day' }, 'clear', {
    language: 'en',
    rotationSeed: 0
  })
  const enPoem1 = resolveHomeGreeting({ skyPhase: 'day' }, 'clear', {
    language: 'en',
    rotationSeed: 1
  })
  assert.equal(enPoem0.source, 'poetry')
  assert.notEqual(enPoem0.title, enPoem1.title)
  assert.match(enPoem0.subtitle, /Mary Oliver/)
  assert.match(enPoem1.subtitle, /William Blake/)

  // 3. Persona-only greeting when persona is set without recent work
  const reviewerZh = resolveHomeGreeting({ skyPhase: 'day' }, 'clear', {
    language: 'zh-CN',
    personaMarkdown: '# 助手风格：严谨审稿人',
    rotationSeed: 0
  })
  assert.equal(reviewerZh.source, 'persona')
  assert.equal(reviewerZh.persona, 'reviewer')
  assert.match(reviewerZh.title, /假设/)

  const conciseEn = resolveHomeGreeting({ skyPhase: 'day' }, 'clear', {
    language: 'en',
    personaMarkdown: '# Assistant Style: Concise & Direct',
    rotationSeed: 0
  })
  assert.equal(conciseEn.source, 'persona')
  assert.equal(conciseEn.persona, 'concise')

  // 4. Behavior + Persona combined greeting
  const attentionWork = [
    {
      session: {
        path: '/tmp/s1.jsonl',
        name: 'RNA-seq QC',
        cwd: '/tmp/proj',
        modifiedAt: '2026-12-23T05:00:00.000Z',
        messageCount: 4,
        firstMessage: 'Check QC',
        status: 'needs_approval' as const
      },
      project: null
    }
  ]
  const attentionGreeting = resolveHomeGreeting({ skyPhase: 'day' }, 'clear', {
    language: 'zh-CN',
    personaMarkdown: '# 助手风格：极简高效',
    recentWork: attentionWork
  })
  assert.equal(attentionGreeting.source, 'behavior')
  assert.equal(attentionGreeting.behavior, 'needs_attention')
  assert.equal(attentionGreeting.persona, 'concise')
  assert.match(attentionGreeting.subtitle, /RNA-seq QC/)

  const nightWork = [
    {
      session: {
        path: '/tmp/s2.jsonl',
        name: 'Figure 2 layout',
        cwd: '/tmp/proj',
        modifiedAt: '2026-12-23T05:00:00.000Z',
        messageCount: 6,
        firstMessage: 'Tune layout'
      },
      project: null
    }
  ]
  const nightMentor = resolveHomeGreeting({ skyPhase: 'night' }, 'snow', {
    language: 'zh-CN',
    personaMarkdown: '# 助手风格：耐心科研导师',
    recentWork: nightWork
  })
  assert.equal(nightMentor.source, 'behavior')
  assert.equal(nightMentor.behavior, 'deep_night_builder')
  assert.match(nightMentor.subtitle, /窗外落雪/)

  // 5. Full-viewport celestial palette sanity check
  const dayState = computeHomeCelestialState(localDate(2026, 12, 23, 12, 0), {
    sunriseLocal: '2026-12-23T06:55',
    sunsetLocal: '2026-12-23T16:48'
  })
  const darkDayPalette = resolveCelestialPalette(dayState, true, 'clear')
  const lightDayPalette = resolveCelestialPalette(dayState, false, 'clear')
  assert.match(darkDayPalette.skyBackdropGradient, /^linear-gradient\(180deg,/)
  assert.match(lightDayPalette.skyBackdropGradient, /^linear-gradient\(180deg,/)
  assert.notEqual(darkDayPalette.skyBackdropGradient, lightDayPalette.skyBackdropGradient)
})
