import { countTokens, Encoding } from '@oh-my-pi/pi-natives'

export type NativeTokenizerEncoding = 'O200kBase' | 'DeepSeekV3' | 'Qwen3'

const ENCODING_MAP: Readonly<Record<NativeTokenizerEncoding, Encoding>> = {
  O200kBase: Encoding.O200kBase,
  DeepSeekV3: Encoding.DeepSeekV3,
  Qwen3: Encoding.Qwen3
}

export function countNativeTokens(
  input: string | string[],
  encoding: NativeTokenizerEncoding = 'O200kBase'
): number {
  return countTokens(input, ENCODING_MAP[encoding])
}
