const unsafeFilename = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu
const reservedDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])\s*(?:\.|$)/iu

export function safeFilename(input: string): string {
  const cleaned = input.toWellFormed().normalize('NFC').replace(unsafeFilename, '_')
    .replace(/^\s+|[.\s]+$/gu, '')
  const filename = reservedDevice.test(cleaned) ? '_' + cleaned : cleaned
  const encoder = new TextEncoder()
  let shortened = ''
  let bytes = 0
  for (const character of filename) {
    bytes += encoder.encode(character).length
    if (bytes > 240) break
    shortened += character
  }
  return shortened.replace(/[.\s]+$/gu, '') || 'attachment'
}

export function parseFilenameHeader(value: string): string {
  return safeFilename(decodeURIComponent(value))
}

export function attachmentContentDisposition(input: string): string {
  const filename = safeFilename(input)
  const fallback = filename.replace(/[^\x20-\x7e]|%/gu, '_')
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}
