import mammoth from 'mammoth'

export const MIME_PDF = 'application/pdf'
export const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const MIME_TXT = 'text/plain'

export const SUPPORTED_MIME_TYPES = [MIME_PDF, MIME_DOCX, MIME_TXT]
export const MAX_FILE_BYTES = 10 * 1024 * 1024

export type ExtractedSegment = {
  text: string
  pageNumber: number | null
}

async function renderPdfPageText(pageData: any): Promise<string> {
  const textContent = await pageData.getTextContent({
    normalizeWhitespace: false,
    disableCombineTextItems: false,
  })
  let lastY: number | undefined
  let text = ''
  for (const item of textContent.items ?? []) {
    const y = item.transform?.[5]
    if (lastY === y || lastY === undefined) {
      text += item.str ?? ''
    } else {
      text += `\n${item.str ?? ''}`
    }
    lastY = y
  }
  return text
}

export async function extractDocumentPages(buffer: Buffer, mimeType: string): Promise<ExtractedSegment[]> {
  if (mimeType === MIME_TXT) {
    return [{ text: buffer.toString('utf-8'), pageNumber: null }]
  }

  if (mimeType === MIME_DOCX) {
    const { value } = await mammoth.extractRawText({ buffer })
    return [{ text: value, pageNumber: null }]
  }

  if (mimeType === MIME_PDF) {
    const pdfParse = (await import('pdf-parse')).default
    const pages: ExtractedSegment[] = []
    let pageCounter = 0

    await pdfParse(buffer, {
      pagerender: async (pageData: any) => {
        pageCounter += 1
        const pageNumber = typeof pageData?.pageNumber === 'number' ? pageData.pageNumber : pageCounter
        const pageText = await renderPdfPageText(pageData)
        pages.push({ text: pageText, pageNumber })
        return pageText
      },
    })

    return pages
  }

  throw new Error(`Unsupported file type: ${mimeType}`)
}

export async function extractText(buffer: Buffer, mimeType: string): Promise<string> {
  const segments = await extractDocumentPages(buffer, mimeType)
  return segments
    .map((segment) => segment.text)
    .filter((text) => text.trim().length > 0)
    .join('\n\n')
}
