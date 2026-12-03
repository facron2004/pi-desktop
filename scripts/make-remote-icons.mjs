/**
 * Generate the icons the installable phone app needs.
 *
 * `build/icon-geometric.png` is the same 1254px master `scripts/make-icon.mjs`
 * downsamples for the desktop icon: the geometric Pi mark on a transparent
 * canvas. A home screen is not a desktop, though. It paints the icon over the
 * wallpaper, Android paints a mask on top of it, and iOS fills a transparent
 * canvas with black — so a bare transparent PNG reads as a floating mark on one
 * and as a white/black tile on the others. Every icon here is opaque: the mark
 * is composited onto `#14161a`, the colour the shell paints its first frame and
 * the manifest declares as `theme_color`, and the maskable variant keeps the
 * mark inside the centre 80% that Android guarantees to keep.
 *
 * `nativeImage` does the resize (the same call `make-icon.mjs` makes), but it
 * has no compositing, and its `toBitmap()` pixel layout is platform specific.
 * So the one step it cannot do is done by hand on the PNG it emits: decode the
 * 8-bit RGBA that `toPNG()` writes, blend it onto the tile, re-encode. The only
 * dependency is Node's own zlib. The decode refuses anything that is not plain
 * 8-bit RGBA rather than guess, and every written file is read back through
 * `nativeImage` so a broken encoder fails here instead of on a phone.
 *
 * Run with: npm run icon:remote
 */
import { app, nativeImage } from 'electron'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const masterFile = path.join(root, 'build', 'icon-geometric.png')
const publicDir = path.join(root, 'src', 'remote', 'public')
const iconDir = path.join(publicDir, 'icons')

/** The tile: the shell's first frame, the manifest theme, the app background. */
const TILE = [0x14, 0x16, 0x1a]
/** Android crops a maskable icon down to its middle 80%; stay inside it. */
const MASKABLE_SCALE = 0.8

const PNG_SIGNATURE = '89504e470d0a1a0a'

let crcTable

function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, tail])
}

/**
 * Reverse the per-scanline filters of an 8-bit RGBA PNG. Only the five filter
 * types of the specification exist, and only the four bytes per pixel the
 * decoder was told to expect are ever addressed.
 */
function unfilterRgba(width, height, raw) {
  const stride = width * 4
  const pixels = Buffer.alloc(stride * height)
  const zeroRow = Buffer.alloc(stride)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const source = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const line = pixels.subarray(y * stride, (y + 1) * stride)
    const above = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : zeroRow
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? line[x - 4] : 0
      const up = above[x]
      const upLeft = x >= 4 ? above[x - 4] : 0
      let value = source[x]
      if (filter === 1) value += left
      else if (filter === 2) value += up
      else if (filter === 3) value += (left + up) >> 1
      else if (filter === 4) {
        const estimate = left + up - upLeft
        const distLeft = Math.abs(estimate - left)
        const distUp = Math.abs(estimate - up)
        const distUpLeft = Math.abs(estimate - upLeft)
        value += distLeft <= distUp && distLeft <= distUpLeft ? left : distUp <= distUpLeft ? up : upLeft
      }
      line[x] = value & 0xff
    }
  }
  return pixels
}

function decodeRgbaPng(bytes) {
  let offset = 8
  let width = 0
  let height = 0
  const parts = []
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.subarray(offset + 4, offset + 8).toString('latin1')
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      // nativeImage writes plain 8-bit RGBA, non-interlaced. Anything else
      // would turn the blend below into a guess, so it is refused instead.
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) {
        throw new Error(`unsupported PNG: bit depth ${data[8]}, colour type ${data[9]}, interlace ${data[12]}`)
      }
    } else if (type === 'IDAT') {
      parts.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += length + 12
  }
  if (!width || !height) throw new Error('PNG has no IHDR')
  return { width, height, pixels: unfilterRgba(width, height, inflateSync(Buffer.concat(parts))) }
}

function encodeRgbaPng(width, height, pixels) {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from(PNG_SIGNATURE, 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/**
 * The mark at `inner` pixels, centred on an opaque `size` tile.
 *
 * The tile is painted first and the mark is blended over it with source-over;
 * because the tile is opaque the result has no transparency left at all, which
 * is the whole point of the composite.
 */
function onTile(master, size, inner) {
  const art = decodeRgbaPng(master.resize({ width: inner, height: inner, quality: 'best' }).toPNG())
  const offset = Math.floor((size - inner) / 2)
  const pixels = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i += 1) {
    pixels[i * 4] = TILE[0]
    pixels[i * 4 + 1] = TILE[1]
    pixels[i * 4 + 2] = TILE[2]
    pixels[i * 4 + 3] = 255
  }
  for (let y = 0; y < inner; y += 1) {
    for (let x = 0; x < inner; x += 1) {
      const from = (y * inner + x) * 4
      const alpha = art.pixels[from + 3]
      if (alpha === 0) continue
      const to = ((y + offset) * size + (x + offset)) * 4
      for (let channel = 0; channel < 3; channel += 1) {
        const over = art.pixels[from + channel] * alpha + TILE[channel] * (255 - alpha)
        pixels[to + channel] = Math.round(over / 255)
      }
    }
  }
  return encodeRgbaPng(size, size, pixels)
}

/** Write the PNG and prove it decodes: a bad encoder fails here, not on a phone. */
function writeIcon(file, bytes, size) {
  const image = nativeImage.createFromBuffer(bytes)
  const actual = image.getSize()
  if (image.isEmpty() || actual.width !== size || actual.height !== size) {
    throw new Error(`${path.basename(file)} decoded to ${actual.width}x${actual.height}, expected ${size}x${size}`)
  }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  console.log(`${path.relative(root, file)} ${actual.width}x${actual.height} ${bytes.length} bytes`)
}

app.whenReady().then(() => {
  try {
    const master = nativeImage.createFromPath(masterFile)
    const source = master.getSize()
    if (master.isEmpty()) throw new Error(`icon source missing: ${masterFile}`)
    if (source.width !== source.height) {
      throw new Error(`icon source is ${source.width}x${source.height}; the tile needs a square master`)
    }

    // The plain icons run the mark to the edge — the master carries its own
    // margin — so the icon matches the desktop one. The maskable one steps back
    // to the 80% Android keeps, or a circular mask would cut the mark's corners.
    const icons = [
      { file: path.join(iconDir, 'icon-192.png'), size: 192, inner: 192 },
      { file: path.join(iconDir, 'icon-512.png'), size: 512, inner: 512 },
      { file: path.join(iconDir, 'icon-maskable-512.png'), size: 512, inner: Math.round(512 * MASKABLE_SCALE) },
      { file: path.join(iconDir, 'apple-touch-icon.png'), size: 180, inner: 180 },
      // Apple looks for the touch icon at the origin, not only in the manifest.
      { file: path.join(publicDir, 'apple-touch-icon.png'), size: 180, inner: 180 }
    ]
    for (const icon of icons) {
      writeIcon(icon.file, onTile(master, icon.size, icon.inner), icon.size)
    }
    app.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    app.exit(1)
  }
})
