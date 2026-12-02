// Regression tests for pdf_to_image. Run with: node --test test/ (from this package).
// The tests build small PDFs inline and mount the plugin with a minimal context, so they do not
// depend on any fixture files or on a live harness process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

/** Build a one-page PDF whose sole page has the given `MediaBox`. */
function buildPdf(mediaBox, { pages = 1 } = {}) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, index) => `${3 + index} 0 R`).join(' ')}] /Count ${pages} >>`]
  for (let index = 0; index < pages; index += 1) objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox.join(' ')}] >>`)
  let body = '%PDF-1.4\n'
  const offsets = []
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

/** Mount the plugin against a real temp directory with a workspace-write sandbox policy. */
function mountPlugin({ cwd, workspaceRoot }) {
  const services = {
    sandboxPolicy: {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot, additionalWritableRoots: [] }),
    },
  }
  const registered = []
  const fs = {
    async resolve(input, opts = {}) {
      const absolute = path.resolve(opts.cwd ?? cwd, input)
      try {
        return { targetKey: await realpath(absolute), displayPath: absolute }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      const missing = [path.basename(absolute)]
      let ancestor = path.dirname(absolute)
      for (;;) {
        try {
          return { targetKey: path.join(await realpath(ancestor), ...missing), displayPath: absolute }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          const parent = path.dirname(ancestor)
          if (parent === ancestor) return { targetKey: absolute, displayPath: absolute }
          missing.unshift(path.basename(ancestor))
          ancestor = parent
        }
      }
    },
    async stat(target) {
      try {
        const info = await stat(target.targetKey)
        return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', size: info.size }
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    },
    readBytes: (target) => readFile(target.targetKey),
    processPath: (target) => target.targetKey,
  }
  const ctx = {
    get: (name) => services[name],
    effect(fn) {
      fn()
    },
    tools: { register: (tool) => (registered.push(tool), () => {}) },
    fs,
    workingDirectory: { ensure: async () => cwd },
  }
  apply(ctx)
  return { tool: registered[0], fs }
}

const agent = { session: {}, options: {} }

async function withTempDir(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdf-to-image-test-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('renders one PDF page to a PNG with the expected pixel size', async () => {
  await withTempDir(async (directory) => {
    const root = path.join(directory, 'root')
    await mkdir(root)
    const input = path.join(directory, 'page.pdf')
    await writeFile(input, buildPdf([0, 0, 100, 100]))
    const { tool } = mountPlugin({ cwd: directory, workspaceRoot: root })
    const value = await tool.execute({ input, output_dir: path.join(root, 'out'), dpi: 72 }, { agent, signal: undefined })
    assert.equal(value.pageCount, 1)
    assert.equal(value.images.length, 1)
    assert.deepEqual([value.images[0].width, value.images[0].height], [100, 100])
    const png = await readFile(value.images[0].file)
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(png.length, value.images[0].bytes)
  })
})

test('rejects a page that renders to an empty bitmap instead of writing a broken PNG', async () => {
  await withTempDir(async (directory) => {
    const root = path.join(directory, 'root')
    await mkdir(root)
    const input = path.join(directory, 'empty-page.pdf')
    await writeFile(input, buildPdf([0, 0, 0.1, 0.1]))
    const outputDir = path.join(root, 'out')
    const { tool } = mountPlugin({ cwd: directory, workspaceRoot: root })
    await assert.rejects(
      tool.execute({ input, output_dir: outputDir }, { agent, signal: undefined }),
      /renders to an empty 0x0 image/,
    )
    assert.deepEqual(await readdir(outputDir), [])
  })
})

test('rejects an output directory that is a junction escaping the writable root', async (t) => {
  await withTempDir(async (directory) => {
    const root = path.join(directory, 'root')
    const outside = path.join(directory, 'outside')
    await mkdir(root)
    await mkdir(outside)
    const link = path.join(root, 'link')
    try {
      await symlink(outside, link, 'junction')
    } catch (error) {
      t.skip(`cannot create a junction on this platform: ${error.code}`)
      return
    }
    const input = path.join(directory, 'page.pdf')
    await writeFile(input, buildPdf([0, 0, 100, 100]))
    const { tool } = mountPlugin({ cwd: directory, workspaceRoot: root })
    await assert.rejects(
      tool.execute({ input, output_dir: link }, { agent, signal: undefined }),
      /allows writes only inside/,
    )
    assert.deepEqual(await readdir(outside), [])
  })
})

test('renders every requested file name with zero-padded page numbers', async () => {
  await withTempDir(async (directory) => {
    const root = path.join(directory, 'root')
    await mkdir(root)
    const input = path.join(directory, 'two-pages.pdf')
    await writeFile(input, buildPdf([0, 0, 144, 72], { pages: 2 }))
    const outputDir = path.join(root, 'out')
    const { tool } = mountPlugin({ cwd: directory, workspaceRoot: root })
    const value = await tool.execute({ input, output_dir: outputDir, dpi: 72 }, { agent, signal: undefined })
    assert.deepEqual(value.images.map((image) => path.basename(image.file)), ['two-pages-p01.png', 'two-pages-p02.png'])
    assert.equal((await readdir(outputDir)).length, 2)
  })
})
