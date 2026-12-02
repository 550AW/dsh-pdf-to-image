/**
 * pdf-to-image — a Host tool that rasterizes PDF pages into PNG files.
 *
 * The tool reads the source through the filesystem service (so the session's
 * read policy applies), renders with PDFium, writes one PNG per page, and can
 * attach the first few pages to its result so the agent sees them directly.
 * Output directories are fenced by the session's sandbox policy; the plugin
 * registers nothing else, so turning it off removes only this tool.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { DPI_DEFAULT, DPI_MAX, DPI_MIN, renderPdf } from './lib/pdf.js'

/** Tool name as registered and shown to the model. */
const TOOL_NAME = 'pdf_to_image'

/** Largest PDF this tool loads in one call. */
const MAX_INPUT_BYTES = 256 * 1024 * 1024

/** Most rendered pages one call attaches for viewing. */
const PREVIEW_LIMIT = 4

/** Tool parameters; the model-facing JSON Schema uses a top-level `required` list. */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    input: {
      type: 'string',
      description: 'Path to the PDF file; relative paths resolve against the session working directory.',
    },
    output_dir: {
      type: 'string',
      description: 'Directory for the PNG files, created when missing. Defaults to "<pdf folder>/<pdf name>-pages". Files with the same names are replaced.',
    },
    pages: {
      type: 'string',
      description: 'Pages to render, one-based: "3", "2-5", "6-" for the rest, or a comma list like "1-3,7"; default is every page.',
    },
    dpi: {
      type: 'integer',
      description: 'Raster resolution from 24 to 600; default 150. 300 is print quality and produces much larger files.',
    },
    preview: {
      type: 'boolean',
      description: 'Attach rendered pages to the result so you can see them; the first four images, and only when the current model accepts image input.',
    },
  },
  required: ['input'],
}

const ATTACHMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string' },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'] },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
  },
  required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    input: { type: 'string', description: 'Absolute path of the rendered PDF.' },
    outputDir: { type: 'string', description: 'Absolute directory holding the rendered PNG files.' },
    pageCount: { type: 'integer', description: 'Pages in the PDF, whether rendered or not.' },
    dpi: { type: 'integer' },
    images: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          page: { type: 'integer' },
          file: { type: 'string', description: 'Absolute path of the rendered PNG.' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          bytes: { type: 'integer' },
          attachment: ATTACHMENT_SCHEMA,
        },
        required: ['page', 'file', 'width', 'height', 'bytes'],
      },
    },
    previewError: { type: 'string', description: 'Why rendered pages were not attached, when preview was requested.' },
  },
  required: ['input', 'outputDir', 'pageCount', 'dpi', 'images'],
}

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'pdf-to-image'

/** Required services: tool registration plus the filesystem and directory the session reads through. */
export const inject = ['tools', 'fs', 'workingDirectory']

/**
 * Register the PDF tool on the plugin context.
 * @param ctx - registration scope; disposing it removes the tool.
 */
export function apply(ctx) {
  const tool = {
    name: TOOL_NAME,
    description: 'Rasterize PDF pages into PNG images. Writes one file per selected page and returns their absolute paths and pixel sizes. Pages default to the whole document, up to 200 per call. Set preview to attach the first four rendered pages for viewing. Encrypted PDFs are not supported.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => renderResult(value),
      presentationMeta: (_args, value) => ({ path: value.input, outputDir: value.outputDir }),
    },
    async execute(args, exec) {
      const request = readArguments(args)
      const { agent, signal } = exec
      if (agent === undefined) {
        throw new Error(`cannot render "${request.input}": pdf_to_image runs only inside an agent step`)
      }
      const cwd = await ctx.workingDirectory.ensure(agent, signal)
      const source = await readSource(ctx, request.input, cwd, signal)
      const outputDir = resolveOutputDir(request.outputDir, source.path, cwd)
      await assertWritable(ctx, agent, outputDir, signal)
      const rendered = await renderPdf({
        data: source.data,
        selection: request.pages,
        dpi: request.dpi,
        outputDir,
        stem: source.stem,
        signal,
      })
      const value = {
        input: source.path,
        outputDir,
        pageCount: rendered.pageCount,
        dpi: rendered.dpi,
        images: rendered.images,
      }
      if (request.preview && rendered.images.length > 0) {
        try {
          await attachPreview(ctx, agent, value.images, signal)
        } catch (error) {
          value.previewError = messageOf(error)
        }
      }
      return value
    },
    presentCall(raw) {
      const input = raw !== null && typeof raw === 'object' && typeof raw.input === 'string' ? raw.input : ''
      if (input === '') return { card: 'generic', title: 'Render PDF pages to PNG', kind: 'edit' }
      return { card: 'generic', title: `Render ${path.basename(input)} to PNG`, kind: 'edit', locations: [{ path: input }] }
    },
  }
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return () => unregister()
  })
}

/** Validate and normalize the model arguments; every rule here is also stated on the parameter. */
function readArguments(args) {
  if (args === null || typeof args !== 'object') {
    throw new Error('pdf_to_image needs an object with an "input" path')
  }
  const { input, output_dir: outputDir, pages, dpi, preview } = args
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error('"input" is required: the path of the PDF file to render')
  }
  if (outputDir !== undefined && (typeof outputDir !== 'string' || outputDir.trim() === '')) {
    throw new Error('"output_dir" must be a non-empty directory path when given')
  }
  if (pages !== undefined && typeof pages !== 'string') {
    throw new Error('"pages" must be a string such as "1-3,7"')
  }
  if (dpi !== undefined && (!Number.isInteger(dpi) || dpi < DPI_MIN || dpi > DPI_MAX)) {
    throw new Error(`"dpi" must be an integer from ${DPI_MIN} to ${DPI_MAX}`)
  }
  if (preview !== undefined && typeof preview !== 'boolean') {
    throw new Error('"preview" must be true or false')
  }
  return {
    input: input.trim(),
    outputDir: outputDir === undefined ? undefined : outputDir.trim(),
    pages: pages === undefined || pages.trim() === '' ? undefined : pages.trim(),
    dpi: dpi === undefined ? DPI_DEFAULT : dpi,
    preview: preview === true,
  }
}

/**
 * Resolve and read the source PDF through the filesystem service.
 * @returns the absolute path, the file stem used for image names, and its bytes.
 */
async function readSource(ctx, input, cwd, signal) {
  const target = await ctx.fs.resolve(input, { cwd, signal })
  const info = await ctx.fs.stat(target, signal)
  if (info === undefined) {
    throw new Error(`cannot read "${target.displayPath}": no such file`)
  }
  if (info.type !== 'file') {
    throw new Error(`cannot read "${target.displayPath}": not a regular file`)
  }
  if (info.size !== undefined && info.size > MAX_INPUT_BYTES) {
    throw new Error(`cannot read "${target.displayPath}": the PDF is larger than the ${MAX_INPUT_BYTES / (1024 * 1024)} MiB input limit`)
  }
  const data = await ctx.fs.readBytes(target, signal, MAX_INPUT_BYTES)
  if (!Buffer.from(data.subarray(0, 1024)).toString('latin1').includes('%PDF-')) {
    throw new Error(`cannot read "${target.displayPath}": the file does not start with a PDF header`)
  }
  const absolute = ctx.fs.processPath(target)
  return { path: absolute, stem: path.basename(absolute, path.extname(absolute)), data }
}

/** Absolute output directory: the requested one, or `<pdf folder>/<pdf name>-pages`. */
function resolveOutputDir(requested, inputPath, cwd) {
  if (requested !== undefined) return path.resolve(cwd, requested)
  return path.join(path.dirname(inputPath), `${path.basename(inputPath, path.extname(inputPath))}-pages`)
}

/**
 * Refuse an output directory the session's sandbox policy does not allow writing to. Without a policy service
 * the harness process keeps its own filesystem access, so the write proceeds. Paths are compared after the
 * filesystem service resolves them, so a symlink or junction inside a writable root cannot smuggle the write out.
 */
async function assertWritable(ctx, agent, outputDir, signal) {
  const policies = ctx.get('sandboxPolicy')
  if (policies === undefined) return
  const policy = policies.resolve({ session: agent.session })
  if (policy.mode === 'danger-full-access') return
  if (policy.mode === 'read-only') {
    throw new Error(`cannot write images to "${outputDir}": the file policy is read-only; switch the permission preset to workspace-write or danger-full-access`)
  }
  const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
  const [resolvedOutput, ...resolvedRoots] = await Promise.all([
    ctx.fs.resolve(outputDir, { signal }),
    ...roots.map((root) => ctx.fs.resolve(root, { signal })),
  ])
  const outputKey = pathKey(ctx, resolvedOutput)
  if (!resolvedRoots.some((resolvedRoot) => isInside(pathKey(ctx, resolvedRoot), outputKey))) {
    throw new Error(`cannot write images to "${outputDir}": the file policy allows writes only inside ${roots.join(', ')}; pass output_dir inside a writable directory`)
  }
}

/** Canonical path of a resolved filesystem target, for containment checks. */
function pathKey(ctx, resolved) {
  return resolved.targetKey ?? ctx.fs.processPath(resolved)
}

/** Whether `target` is `root` or a descendant of it, by canonical path comparison. */
function isInside(root, target) {
  const relative = path.relative(root, path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Save the first rendered pages as attachments and record each stored reference on its image entry.
 * Images are read back from the files the call just wrote.
 */
async function attachPreview(ctx, agent, images, signal) {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    throw new Error('no attachment service is mounted, so rendered pages cannot be attached')
  }
  const llm = ctx.get('llm')
  const header = agent.session.requestHeader()?.config
  const provider = header?.provider ?? agent.options?.provider
  const model = header?.model ?? agent.options?.model
  if (llm !== undefined && provider !== undefined && model !== undefined) {
    const { inputModalities = [] } = await llm.resolveModelInfo(provider, model, signal)
    if (!inputModalities.includes('image')) {
      throw new Error(`the current model "${model}" does not accept image input; retry without preview`)
    }
  }
  const chosen = images.slice(0, PREVIEW_LIMIT)
  const saved = await attachments.saveImages(await Promise.all(chosen.map(async (image) => ({
    data: await readFile(image.file),
    mediaType: 'image/png',
    name: path.basename(image.file),
  }))))
  chosen.forEach((image, index) => {
    const reference = saved[index]
    image.attachment = {
      attachmentId: reference.attachmentId,
      mediaType: reference.mediaType,
      bytes: reference.bytes,
      width: reference.width,
      height: reference.height,
    }
  })
}

/** Model-facing projection of one successful render. */
function renderResult(value) {
  const images = value.images
  const count = images.length
  const blocks = [{
    type: 'text',
    text: `Rendered ${count} of ${value.pageCount} page${value.pageCount === 1 ? '' : 's'} of ${value.input} at ${value.dpi} DPI.\nOutput directory: ${value.outputDir}`,
  }]
  const listed = images.slice(0, 10)
  if (listed.length > 0) {
    const lines = listed.map((image) => `- page ${image.page}: ${image.file} (${image.width}x${image.height}, ${formatBytes(image.bytes)})`)
    const omitted = count - listed.length
    if (omitted > 0) lines.push(`- ...and ${omitted} more file${omitted === 1 ? '' : 's'} in the same directory`)
    blocks.push({ type: 'text', text: lines.join('\n') })
  }
  if (value.previewError !== undefined) {
    blocks.push({ type: 'text', text: `Preview unavailable: ${value.previewError}` })
  }
  const attached = images.filter((image) => image.attachment !== undefined).length
  if (attached > 0 && attached < count) {
    blocks.push({ type: 'text', text: `Preview shows the first ${attached} of ${count} rendered pages; the other file${count - attached === 1 ? ' is' : 's are'} on disk.` })
  }
  for (const image of images) {
    if (image.attachment === undefined) continue
    blocks.push({ type: 'text', text: `Page ${image.page}: ${image.attachment.width}x${image.attachment.height} px` })
    blocks.push({ type: 'image', attachment: { ...image.attachment } })
  }
  return blocks
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
