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
import {
  buildSunSurfaceStyles,
  resolveCloudTintTone
} from '../src/renderer/src/features/home/lib/homeAtmosphereTextures'
import { createHomeWeatherService, mapWmoWeatherCode } from '../src/main/ipc/home-weather'
import {
  buildLocationHelperInfoPlist,
  parseSystemLocationJson,
  searchOpenMeteoCities
} from '../src/main/ipc/home-weather-system-location'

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

test('foreign VPN/proxy coordinates in a different timezone do not distort local sunrise or show moon at 10:06', () => {
  const morningLocal = localDate(2026, 12, 24, 10, 6)
  const localOffsetMinutesEast = -morningLocal.getTimezoneOffset()
  const antipodalLongitude = localOffsetMinutesEast >= 0 ? -97.82 : 116.4
  const remoteOffsetSeconds = (localOffsetMinutesEast >= 0 ? -360 : 480) * 60

  const state = computeHomeCelestialState(morningLocal, {
    latitude: 37.75,
    longitude: antipodalLongitude,
    sunriseLocal: '2026-12-23T07:38',
    sunsetLocal: '2026-12-23T17:12',
    utcOffsetSeconds: remoteOffsetSeconds
  })

  assert.equal(state.body, 'sun')
  assert.ok(
    state.sunriseMinutes < 540,
    `expected realistic local sunrise, got ${state.sunriseTimeText}`
  )
  assert.notEqual(state.sunriseTimeText, '10:30')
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
  assert.match(backdropMarkup, /<canvas/)
  assert.match(backdropMarkup, /phiHomeCloudDrift/)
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
  assert.match(usCapsuleMarkup, /点击填入详细天气预报提示词/)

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
    assert.doesNotMatch(offlineEnMarkup, /Sunrise|Sunset/)
    assert.match(offlineEnMarkup, /Click to fill a weather forecast prompt/)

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

test('resolveHomeGreeting always renders assistant persona or independent Chinese/English philosophical poetry without conversation hijacking', () => {
  // 1. Persona archetype detection across Chinese & English presets
  assert.equal(detectPersonaArchetype(''), 'none')
  assert.equal(detectPersonaArchetype('# 助手风格：极简高效\n- 务实直接'), 'concise')
  assert.equal(detectPersonaArchetype('# 助手风格：严谨审稿人\n- 批判性思维'), 'reviewer')
  assert.equal(detectPersonaArchetype('# Assistant Style: Research Mentor\n- Patient'), 'mentor')
  assert.equal(detectPersonaArchetype('# 助手风格：双语学术写作'), 'academic')
  assert.equal(detectPersonaArchetype('幽默风趣一点，可以偶尔吐槽'), 'playful')
  assert.equal(detectPersonaArchetype('# My Special Companion'), 'custom')

  // 2. Fallback to language-native philosophical poetry (not translations) when no persona exists
  const zhPool = getPhilosophicalPoetryPool('zh-CN')
  const enPool = getPhilosophicalPoetryPool('en')
  assert.ok(zhPool.length >= 5)
  assert.ok(enPool.length >= 5)

  const zhPoem0 = resolveHomeGreeting({
    language: 'zh-CN',
    rotationSeed: 0
  })
  const zhPoem1 = resolveHomeGreeting({
    language: 'zh-CN',
    rotationSeed: 1
  })
  assert.equal(zhPoem0.source, 'poetry')
  assert.equal(zhPoem1.source, 'poetry')
  assert.notEqual(zhPoem0.title, zhPoem1.title)
  assert.match(zhPoem0.title, /行到水穷处/)

  const enPoem0 = resolveHomeGreeting({
    language: 'en',
    rotationSeed: 0
  })
  const enPoem1 = resolveHomeGreeting({
    language: 'en',
    rotationSeed: 1
  })
  assert.equal(enPoem0.source, 'poetry')
  assert.notEqual(enPoem0.title, enPoem1.title)
  assert.match(enPoem0.subtitle, /Mary Oliver/)
  assert.match(enPoem1.subtitle, /William Blake/)

  // 3. Persona greeting when persona is set
  const reviewerZh = resolveHomeGreeting({
    language: 'zh-CN',
    personaMarkdown: '# 助手风格：严谨审稿人',
    rotationSeed: 0
  })
  assert.equal(reviewerZh.source, 'persona')
  assert.equal(reviewerZh.persona, 'reviewer')
  assert.match(reviewerZh.title, /假设/)

  const conciseEn = resolveHomeGreeting({
    language: 'en',
    personaMarkdown: '# Assistant Style: Concise & Direct',
    rotationSeed: 0
  })
  assert.equal(conciseEn.source, 'persona')
  assert.equal(conciseEn.persona, 'concise')

  // 4. Full-viewport celestial palette sanity check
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

test('HomeWeatherService intercepts IP timezone mismatch in auto mode and bypasses IP lookup for manual/system preferences', async () => {
  const fetchedUrls: string[] = []
  const service = createHomeWeatherService({
    now: () => 1_700_000_000_000,
    fetchImpl: async (input) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.includes('geojs.io')) {
        return new Response(
          JSON.stringify({
            latitude: '37.751',
            longitude: '-97.822',
            city: 'Kansas',
            country_code: 'US'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      const isShanghai = url.includes('latitude=31.23')
      return new Response(
        JSON.stringify({
          utc_offset_seconds: isShanghai ? 28_800 : -21_600,
          current: {
            temperature_2m: isShanghai ? 19.5 : -2.1,
            weather_code: 0,
            is_day: 1,
            wind_speed_10m: 9.2
          },
          daily: {
            sunrise: ['2026-12-23T06:50'],
            sunset: ['2026-12-23T17:01']
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })

  const mismatch = await service.getSnapshot({
    localUtcOffsetMinutes: 480,
    locationPreference: { mode: 'auto' }
  })
  assert.equal(mismatch.status, 'location_mismatch')
  assert.equal(mismatch.detectedCity, 'Kansas')
  assert.equal(mismatch.detectedCountryCode, 'US')
  assert.equal(mismatch.temperatureC, undefined)

  fetchedUrls.length = 0
  const manual = await service.getSnapshot({
    localUtcOffsetMinutes: 480,
    locationPreference: {
      mode: 'manual',
      city: 'Shanghai',
      countryCode: 'CN',
      latitude: 31.23,
      longitude: 121.47
    }
  })
  assert.equal(manual.status, 'ok')
  assert.equal(manual.city, 'Shanghai')
  assert.equal(manual.temperatureC, 19.5)
  assert.equal(manual.locationSource, 'manual')
  assert.equal(
    fetchedUrls.some((url) => url.includes('geojs.io')),
    false
  )
})

test('parseSystemLocationJson and searchOpenMeteoCities handle valid, denied, timeout, and empty inputs safely', async () => {
  const ok = parseSystemLocationJson(
    '{"ok":true,"latitude":31.2304,"longitude":121.4737,"city":"Shanghai","countryCode":"cn"}'
  )
  assert.deepEqual(ok, {
    ok: true,
    latitude: 31.2304,
    longitude: 121.4737,
    city: 'Shanghai',
    countryCode: 'CN'
  })
  assert.deepEqual(parseSystemLocationJson('{"ok":false,"reason":"denied"}'), {
    ok: false,
    reason: 'denied'
  })
  assert.deepEqual(parseSystemLocationJson('{"ok":false,"reason":"timeout"}'), {
    ok: false,
    reason: 'timeout'
  })
  assert.deepEqual(parseSystemLocationJson('not-json'), {
    ok: false,
    reason: 'unavailable'
  })

  let called = 0
  const emptyResult = await searchOpenMeteoCities(async () => {
    called += 1
    return new Response('{}')
  }, '   ')
  assert.deepEqual(emptyResult, [])
  assert.equal(called, 0)

  const cities = await searchOpenMeteoCities(
    async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              id: 1796236,
              name: 'Shanghai',
              admin1: 'Shanghai',
              country: 'China',
              country_code: 'cn',
              latitude: 31.22222,
              longitude: 121.45806,
              timezone: 'Asia/Shanghai'
            }
          ]
        }),
        { status: 200 }
      ),
    'Shanghai',
    'zh-CN'
  )
  assert.equal(cities.length, 1)
  assert.equal(cities[0].name, 'Shanghai')
  assert.equal(cities[0].countryCode, 'CN')
  assert.equal(cities[0].admin1, undefined)
})

test('buildLocationHelperInfoPlist declares macOS CoreLocation TCC bundle metadata', () => {
  const plist = buildLocationHelperInfoPlist()
  assert.match(
    plist,
    /<key>CFBundleIdentifier<\/key>\s*<string>cn\.phiscience\.phi\.location-helper<\/string>/
  )
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>PhiLocationHelper<\/string>/)
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/)
  assert.match(plist, /<key>NSLocationUsageDescription<\/key>/)
  assert.match(plist, /<key>NSLocationWhenInUseUsageDescription<\/key>/)
})

test('HomeWeatherCapsule renders clickable mismatch bubble and location trigger when IP timezone mismatches', () => {
  setUiLanguage('zh-CN')
  const lightTheme = createTheme({ palette: { mode: 'light' } })
  const dayState = computeHomeCelestialState(localDate(2026, 12, 23, 10, 30), {
    sunriseLocal: '2026-12-23T06:55',
    sunsetLocal: '2026-12-23T16:48'
  })
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: lightTheme },
      createElement(HomeWeatherCapsule, {
        celestial: dayState,
        weather: {
          status: 'location_mismatch',
          fetchedAt: '2026-12-23T02:30:00.000Z',
          detectedCity: 'Kansas',
          detectedCountryCode: 'US',
          locationSource: 'ip'
        },
        enableLocationPicker: true,
        onAskForecast: () => undefined
      })
    )
  )
  assert.match(markup, /data-phi-home-location-mismatch="true"/)
  assert.match(markup, /data-phi-home-weather-location-trigger="true"/)
  assert.match(markup, /Kansas/)
  assert.doesNotMatch(markup, /-2°C/)
})

test('searchOpenMeteoCities retries short CJK city names with 市 suffix and falls back to Nominatim', async () => {
  const seenUrls: string[] = []
  const withSuffix = await searchOpenMeteoCities(
    async (input) => {
      const url = String(input)
      seenUrls.push(url)
      if (url.includes(encodeURIComponent('厦门市'))) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 1790645,
                name: '厦门市',
                admin1: '福建省',
                country: '中国',
                country_code: 'CN',
                latitude: 24.4798,
                longitude: 118.0894,
                timezone: 'Asia/Shanghai'
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    },
    '厦门',
    'zh-CN'
  )
  assert.equal(withSuffix.length, 1)
  assert.equal(withSuffix[0].name, '厦门市')
  assert.equal(withSuffix[0].countryCode, 'CN')
  assert.ok(seenUrls.some((url) => url.includes(encodeURIComponent('厦门市'))))

  const nominatimFallback = await searchOpenMeteoCities(
    async (input) => {
      const url = String(input)
      if (url.includes('nominatim.openstreetmap.org')) {
        return new Response(
          JSON.stringify([
            {
              place_id: 9988,
              name: '厦门市',
              display_name: '厦门市, 福建省, 中国',
              lat: '24.4798',
              lon: '118.0894',
              address: {
                city: '厦门市',
                state: '福建省',
                country: '中国',
                country_code: 'cn'
              }
            }
          ]),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    },
    '厦门',
    'zh-CN'
  )
  assert.equal(nominatimFallback.length, 1)
  assert.equal(nominatimFallback[0].name, '厦门市')
  assert.equal(nominatimFallback[0].admin1, '福建省')
  assert.equal(nominatimFallback[0].countryCode, 'CN')
})

test('rainy and drizzle weather dim sky, veil sun orb, and shift light-mode clouds to overcast slate', () => {
  const noon = computeHomeCelestialState(localDate(2026, 12, 23, 12, 0), {
    sunriseLocal: '2026-12-23T06:55',
    sunsetLocal: '2026-12-23T16:48'
  })
  const clearPalette = resolveCelestialPalette(noon, false, 'clear')
  const drizzlePalette = resolveCelestialPalette(noon, false, 'drizzle')
  const rainPalette = resolveCelestialPalette(noon, false, 'rain')

  assert.ok(drizzlePalette.cloudDim < clearPalette.cloudDim)
  assert.ok(rainPalette.cloudDim < drizzlePalette.cloudDim)
  assert.notEqual(drizzlePalette.skyBackdropGradient, clearPalette.skyBackdropGradient)
  assert.notEqual(rainPalette.skyBackdropGradient, clearPalette.skyBackdropGradient)

  const clearSun = buildSunSurfaceStyles(clearPalette.orbWarmth, clearPalette.cloudDim)
  const drizzleSun = buildSunSurfaceStyles(drizzlePalette.orbWarmth, drizzlePalette.cloudDim)
  const rainSun = buildSunSurfaceStyles(rainPalette.orbWarmth, rainPalette.cloudDim)

  assert.ok(drizzleSun.opacity < clearSun.opacity)
  assert.ok(rainSun.opacity < drizzleSun.opacity)
  assert.match(drizzleSun.surfaceBg, /#e2e8f0/)
  assert.match(rainSun.surfaceBg, /#e2e8f0/)

  assert.equal(resolveCloudTintTone(clearPalette, false, 'clear'), 'day')
  assert.equal(resolveCloudTintTone(drizzlePalette, false, 'drizzle'), 'overcast')
  assert.equal(resolveCloudTintTone(rainPalette, false, 'rain'), 'overcast')
  assert.equal(resolveCloudTintTone(rainPalette, true, 'rain'), 'storm')
})

test('Meeus ephemeris renders simultaneous daytime Sun & Moon (日月同辉), points bright limb toward Sun, and hides sub-horizon Moon before late moonrise', () => {
  setUiLanguage('zh-CN')
  const darkTheme = createTheme({ palette: { mode: 'dark' } })
  const alignedLocFor = (d: Date): { latitude: number; longitude: number } => ({
    latitude: 34.05,
    longitude: -d.getTimezoneOffset() / 4
  })

  // 1. Morning Waning Gibbous (~5 days after Dec 24 Full Moon): both rising Sun (East/left)
  //    and setting Waning Gibbous Moon (West/right) are simultaneously above the horizon.
  const morningDate = localDate(2026, 12, 29, 8, 45)
  const morningCoVisible = computeHomeCelestialState(morningDate, alignedLocFor(morningDate))
  assert.equal(morningCoVisible.sun.visible, true)
  assert.equal(morningCoVisible.moon.renderVisible, true)
  assert.equal(morningCoVisible.coVisible, true)
  assert.ok(
    morningCoVisible.sun.arc.orbX < morningCoVisible.moon.arc.orbX,
    'morning Sun sits in the eastern sky while Waning Gibbous Moon sets in the western sky'
  )
  assert.ok(Math.abs(morningCoVisible.moon.screenBrightLimbDeg) > 90)

  const coVisibleBackdrop = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: darkTheme },
      createElement(HomeCelestialBackdrop, {
        celestial: morningCoVisible,
        condition: 'clear',
        prefersReducedMotion: false
      })
    )
  )
  assert.match(coVisibleBackdrop, /data-phi-celestial-covisible="true"/)
  assert.match(coVisibleBackdrop, /data-phi-celestial-orb="sun"/)
  assert.match(coVisibleBackdrop, /data-phi-celestial-orb="moon"/)
  assert.match(coVisibleBackdrop, /data-phi-moon-daytime="true"/)
  assert.match(coVisibleBackdrop, /data-phi-celestial-secondary-arc="moon"/)

  const coVisibleCapsule = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: darkTheme },
      createElement(HomeWeatherCapsule, {
        celestial: morningCoVisible,
        weather: { status: 'offline', fetchedAt: '2026-12-29T08:45:00.000Z' }
      })
    )
  )
  assert.match(coVisibleCapsule, /日月同辉/)
  assert.match(coVisibleCapsule, /日行 \d+% · 月行 \d+%/)

  // 2. Afternoon First Quarter (~Dec 17 15:15 local): rising First Quarter Moon in East/mid-sky
  //    co-visible with setting afternoon Sun in West; Moon's lit limb points rightward toward Sun.
  const afternoonDate = localDate(2026, 12, 17, 15, 15)
  const afternoonCoVisible = computeHomeCelestialState(afternoonDate, alignedLocFor(afternoonDate))
  assert.equal(afternoonCoVisible.coVisible, true)
  assert.ok(afternoonCoVisible.moon.arc.orbX < afternoonCoVisible.sun.arc.orbX)
  assert.ok(Math.abs(afternoonCoVisible.moon.screenBrightLimbDeg) < 90)

  // 3. Evening before late Waning Gibbous moonrise (Dec 28 19:58 local): both Sun and Moon are
  //    below the horizon, so no fake Moon orb is rendered and capsule shows upcoming moonrise time.
  const eveningPreRiseDate = localDate(2026, 12, 28, 19, 58)
  const eveningPreRise = computeHomeCelestialState(
    eveningPreRiseDate,
    alignedLocFor(eveningPreRiseDate)
  )
  assert.equal(eveningPreRise.sun.visible, false)
  assert.equal(eveningPreRise.moon.visible, false)
  assert.equal(eveningPreRise.moon.renderVisible, false)
  assert.ok(eveningPreRise.moon.nextRiseTimeText, 'expected upcoming moonrise local clock')

  const moonlessBackdrop = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: darkTheme },
      createElement(HomeCelestialBackdrop, {
        celestial: eveningPreRise,
        condition: 'clear',
        prefersReducedMotion: false
      })
    )
  )
  assert.doesNotMatch(moonlessBackdrop, /data-phi-celestial-orb="moon"/)
  assert.doesNotMatch(moonlessBackdrop, /data-phi-celestial-orb="sun"/)
  assert.match(moonlessBackdrop, /data-phi-home-starfield="true"/)

  const moonlessCapsule = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: darkTheme },
      createElement(HomeWeatherCapsule, {
        celestial: eveningPreRise,
        weather: { status: 'offline', fetchedAt: '2026-12-28T19:58:00.000Z' }
      })
    )
  )
  assert.match(moonlessCapsule, /月出 \d{2}:\d{2}/)
  assert.doesNotMatch(moonlessCapsule, /月行/)
})
