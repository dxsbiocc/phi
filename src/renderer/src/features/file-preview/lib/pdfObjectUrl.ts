import { filePreviewCopy } from './filePreviewUiCopy'
export function pdfObjectUrlFromDataUrl(dataUrl: string): string {
  const prefix = 'data:application/pdf;base64,'
  if (!dataUrl.startsWith(prefix)) throw new Error(filePreviewCopy.invalidPdf)
  const binary = atob(dataUrl.slice(prefix.length))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
}
