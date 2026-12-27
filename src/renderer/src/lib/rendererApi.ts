import type { RendererApi } from '../types'

export function getRendererApi(): RendererApi {
  return (globalThis as unknown as { window?: { api: RendererApi } }).window?.api as RendererApi
}
