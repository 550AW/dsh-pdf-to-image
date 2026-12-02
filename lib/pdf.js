/**
 * PDF page rasterization for the pdf-to-image plugin.
 *
 * PDFium (WebAssembly, the engine Chrome uses for PDFs) renders a page into a
 * raw RGBA bitmap; pngjs encodes those bytes as PNG. One call loads the
 * document once, renders only the requested pages in document order, and
 * writes one file per page so a long document never holds every bitmap in
 * memory at the same time.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PNG } from 'pngjs'
import { PDFiumLibrary } from '@hyzyla/pdfium'

/** Lowest accepted raster resolution, in dots per inch. */
export const DPI_MIN = 24

/** Highest accepted raster resolution, in dots per inch. */
export const DPI_MAX = 600

/** Most pages one call may render. */
export const PAGE_LIMIT = 200

/** Largest bitmap one page may produce, in pixels. */
export const PAGE_PIXEL_LIMIT = 40_000_000

/** Default raster resolution, in dots per inch: readable on screen, small files. */
export const DPI_DEFAULT = 150

/** PDFium compiles its WebAssembly module once; every call reuses that instance. */
let libraryPromise

async function library() {
  try {
    libraryPromise ??= PDFiumLibrary.init()
    return await libraryPromise
  } catch (error) {
    libraryPromise = undefined
    throw error
  }
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Turn a page selection such as `"1-3,7"` into sorted, unique, one-based page
 * numbers.
 * @param spec - selection text; `undefined`, `null`, or empty selects every page.
 * @param pageCount - pages the document contains.
 * @returns the selected pages in document order.
 */
export function parsePageSelection(spec, pageCount) {
  if (pageCount < 1) throw new Error('the PDF has no pages')
  if (spec === undefined || spec === null || spec.trim() === '') {
    if (pageCount > PAGE_LIMIT) {
      throw new Error(`this PDF has ${pageCount} pages and one call renders at most ${PAGE_LIMIT}; pass pages such as "1-${PAGE_LIMIT}" to render a range`)
    }
    return Array.from({ length: pageCount }, (_, index) => index + 1)
  }
  const pages = new Set()
  for (const raw of spec.split(',')) {
    const token = raw.trim()
    if (token === '') {
      throw new Error(`pages "${spec}" has an empty entry; use a list such as "1-3,7"`)
    }
    const match = /^(\d+)(?:\s*-\s*(\d*))?$/.exec(token)
    if (match === null) {
      throw new Error(`pages entry "${token}" is not a page number or range; use "3", "2-5", or "6-"`)
    }
    const start = Number(match[1])
    const end = match[2] === undefined ? start : match[2] === '' ? pageCount : Number(match[2])
    if (start < 1 || end < 1) {
      throw new Error(`page numbers start at 1; "${token}" is not a page number`)
    }
    if (match[2] === '' && start > pageCount) {
      throw new Error(`page ${start} is beyond this PDF, which has ${pageCount} page${pageCount === 1 ? '' : 's'}`)
    }
    if (end < start) {
      throw new Error(`pages range "${token}" ends before it starts`)
    }
    if (end > pageCount) {
      throw new Error(`pages range "${token}" is outside this PDF, which has ${pageCount} page${pageCount === 1 ? '' : 's'}`)
    }
    for (let page = start; page <= end; page += 1) {
      pages.add(page)
      if (pages.size > PAGE_LIMIT) {
        throw new Error(`pages selects more than ${PAGE_LIMIT} pages, the per-call limit; render a smaller range`)
      }
    }
  }
  return [...pages].sort((left, right) => left - right)
}

/** Encode one rendered raw bitmap as PNG bytes. */
function encodePng({ data, width, height }) {
  const png = new PNG({ width, height })
  png.data = Buffer.from(data)
  return PNG.sync.write(png)
}

/**
 * Render selected pages of a PDF into one PNG file per page.
 * @param options - document bytes, selection text, resolution, target directory, and cancel signal.
 * @returns the document page count and rendered images in document order.
 */
export async function renderPdf(options) {
  const { data, selection, dpi, outputDir, stem, signal } = options
  signal?.throwIfAborted()
  const pdfium = await library()
  let document
  try {
    document = await pdfium.loadDocument(data)
  } catch (error) {
    throw new Error(`the PDF could not be opened (it may be encrypted or damaged): ${describe(error)}`)
  }
  try {
    const pageCount = document.getPageCount()
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      throw new Error('the PDF has no pages')
    }
    const pages = parsePageSelection(selection, pageCount)
    const scale = dpi / 72
    const width = Math.max(2, String(pageCount).length)
    await mkdir(outputDir, { recursive: true })
    const images = []
    try {
      for (const page of pages) {
        signal?.throwIfAborted()
        const handle = document.getPage(page - 1)
        try {
          const size = handle.getOriginalSize()
          const pixels = Math.round(size.originalWidth * scale) * Math.round(size.originalHeight * scale)
          if (pixels > PAGE_PIXEL_LIMIT) {
            throw new Error(`page ${page} would render to ${pixels} pixels, above the ${PAGE_PIXEL_LIMIT / 1_000_000} MP per-page limit; render it at a lower dpi or a smaller page size`)
          }
          const rendered = await handle.render({ scale, render: encodePng })
          if (!(rendered.width > 0 && rendered.height > 0) || rendered.data.length === 0) {
            throw new Error(`page ${page} renders to an empty ${rendered.width}x${rendered.height} image; the page is missing or has no printable area`)
          }
          signal?.throwIfAborted()
          const file = path.join(outputDir, `${stem}-p${String(page).padStart(width, '0')}.png`)
          await writeFile(file, rendered.data)
          images.push({ page, file, width: rendered.width, height: rendered.height, bytes: rendered.data.length })
        } finally {
          handle.close()
        }
      }
    } catch (error) {
      if (images.length === 0) throw error
      throw new Error(`${describe(error)} (${images.length} earlier page${images.length === 1 ? '' : 's'} already written to ${outputDir})`)
    }
    return { pageCount, dpi, pages, images }
  } finally {
    document.destroy()
  }
}
