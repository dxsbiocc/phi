import { chatCopy } from '../lib/chatCopy'
import { formatUserFacingError } from '../../../lib/userFacingError'
import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react'

import {
  MAX_PROMPT_IMAGE_BYTES,
  MAX_PROMPT_IMAGES,
  type PromptImageInput,
  type PromptImageMimeType
} from '../../../../../shared/promptImageTypes'

function readClipboardImage(file: File): Promise<PromptImageInput> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(chatCopy.unableToReadClipboardImage))
    reader.onload = () => {
      const value = reader.result
      const match =
        typeof value === 'string'
          ? /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(value)
          : null
      if (!match) {
        reject(new Error(chatCopy.unsupportedClipboardImageFormat))
        return
      }
      resolve({ mimeType: match[1] as PromptImageMimeType, data: match[2] })
    }
    reader.readAsDataURL(file)
  })
}

export function usePastedImages(input: {
  images: PromptImageInput[]
  supportsImages?: boolean
  onImagesAdded?: (images: PromptImageInput[]) => void
}): {
  pasteError: string | null
  isReading: boolean
  onPaste: (event: ClipboardEvent<HTMLDivElement>) => void
} {
  const { images, supportsImages, onImagesAdded } = input
  const [pasteErrorState, setPasteErrorState] = useState<{
    message: string
    supportsImages: boolean | undefined
  } | null>(null)
  const [isReading, setIsReading] = useState(false)
  const activeReadsRef = useRef(0)
  const pendingImagesCountRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const pasteError =
    pasteErrorState && pasteErrorState.supportsImages === supportsImages
      ? pasteErrorState.message
      : null

  const onPaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>): void => {
      const files = Array.from(event.clipboardData.items)
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null)
      if (files.length === 0) return
      event.preventDefault()
      setPasteErrorState(null)
      if (supportsImages === false) {
        setPasteErrorState({
          message: chatCopy.theCurrentModelDoesNotSupportImagesChooseAnotherModel,
          supportsImages
        })
        return
      }
      if (images.length + pendingImagesCountRef.current + files.length > MAX_PROMPT_IMAGES) {
        setPasteErrorState({
          message: chatCopy.pasteUpToValueImagesAtATime(MAX_PROMPT_IMAGES),
          supportsImages
        })
        return
      }
      if (files.some((file) => file.size === 0 || file.size > MAX_PROMPT_IMAGE_BYTES)) {
        setPasteErrorState({
          message: chatCopy.eachImageMustBeSmallerThan8MB,
          supportsImages
        })
        return
      }
      activeReadsRef.current += 1
      pendingImagesCountRef.current += files.length
      setIsReading(true)
      void Promise.all(files.map(readClipboardImage))
        .then((nextImages) => {
          if (!mountedRef.current) return
          onImagesAdded?.(nextImages)
        })
        .catch((error: unknown) => {
          if (!mountedRef.current) return
          setPasteErrorState({
            message: formatUserFacingError(error, chatCopy.unableToReadClipboardImage),
            supportsImages
          })
        })
        .finally(() => {
          pendingImagesCountRef.current = Math.max(0, pendingImagesCountRef.current - files.length)
          activeReadsRef.current = Math.max(0, activeReadsRef.current - 1)
          if (mountedRef.current && activeReadsRef.current === 0) {
            setIsReading(false)
          }
        })
    },
    [images.length, onImagesAdded, supportsImages]
  )
  return { pasteError, isReading, onPaste }
}
