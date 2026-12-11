import { deflateSync, inflateSync } from 'node:zlib'

export type RgbaImage = { width: number; height: number; rgba: Uint8Array }
export const MAX_PNG_BYTES = 8 * 1024 * 1024
const MAX_PIXELS = 2048 * 2048
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
	for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0)
	return i
})

function crc(bytes: Uint8Array): number {
	let result = 0xffffffff
	for (const byte of bytes) result = (result >>> 8) ^ crcTable[(result ^ byte) & 255]
	return (result ^ 0xffffffff) >>> 0
}

function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
	const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
	let at = 0
	for (const part of parts) {
		bytes.set(part, at)
		at += part.length
	}
	return bytes
}

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c
	const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c)
	return da <= db && da <= dc ? a : db <= dc ? b : c
}

export function decodePng(png: Uint8Array): RgbaImage {
	if (png.length > MAX_PNG_BYTES || !SIGNATURE.every((n, i) => png[i] === n)) throw new Error('Invalid PNG signature or size')
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
	let width = 0, height = 0, depth = 0, color = 0, channels = 0
	let palette: Uint8Array | undefined, transparency: Uint8Array | undefined
	let ended = false, dataEnded = false
	const parts: Uint8Array[] = []
	for (let at = 8, chunks = 0; at < png.length;) {
		if (++chunks > 8192) throw new Error('Too many PNG chunks')
		if (png.length - at < 12) throw new Error('Truncated PNG chunk')
		const len = view.getUint32(at)
		const end = at + 8 + len
		if (end + 4 > png.length) throw new Error('Truncated PNG chunk data')
		const type = String.fromCharCode(...png.subarray(at + 4, at + 8))
		if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) throw new Error('Invalid PNG chunk name')
		if (crc(png.subarray(at + 4, end)) !== view.getUint32(end)) throw new Error('Invalid PNG CRC')
		const chunk = png.subarray(at + 8, end)
		if (at === 8 && type !== 'IHDR') throw new Error('Missing PNG header')
		if (parts.length > 0 && type !== 'IDAT') dataEnded = true
		switch (type) {
			case 'IHDR':
				if (at !== 8 || len !== 13) throw new Error('Invalid PNG header')
				width = view.getUint32(at + 8); height = view.getUint32(at + 12)
				depth = chunk[8]; color = chunk[9]
				channels = [1, 0, 3, 1, 2, 0, 4][color] ?? 0
				if (!width || !height || width * height > MAX_PIXELS || width > 4096 || height > 4096) throw new Error('PNG dimensions out of bounds')
				if (!channels || (depth !== 8 && !(color === 3 && [1, 2, 4].includes(depth))) || chunk[10] || chunk[11] || chunk[12]) {
					throw new Error('Unsupported PNG encoding')
				}
				break
			case 'PLTE':
				if (palette || transparency || parts.length || color === 0 || color === 4 || !len || len % 3 || len > 768 || (color === 3 && len / 3 > 2 ** depth)) throw new Error('Invalid PNG palette')
				palette = chunk
				break
			case 'tRNS':
				if (transparency || parts.length || !(color === 0 && len === 2 && !chunk[0] || color === 2 && len === 6 && !chunk[0] && !chunk[2] && !chunk[4] || color === 3 && palette && len > 0 && len <= palette.length / 3)) {
					throw new Error('Invalid PNG transparency')
				}
				transparency = chunk
				break
			case 'IDAT':
				if (dataEnded || (color === 3 && !palette)) throw new Error('Invalid PNG data order')
				parts.push(chunk)
				break
			case 'IEND':
				if (len || end + 4 !== png.length) throw new Error('Invalid PNG end')
				ended = true
				break
			default:
				if (/^[A-Z]/.test(type) || type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw new Error(`Unsupported PNG chunk: ${type}`)
		}
		at = end + 4
	}
	if (!ended || !parts.length) throw new Error('Incomplete PNG')
	const stride = Math.ceil(width * channels * depth / 8)
	const length = (stride + 1) * height
	const compressed = joinBytes(parts)
	const { buffer: pixels, engine } = inflateSync(compressed, { maxOutputLength: length, info: true })
	if (pixels.length !== length || engine.bytesWritten !== compressed.length) throw new Error('Incorrect PNG data length')
	const rgba = new Uint8Array(width * height * 4)
	const bpp = Math.ceil(channels * depth / 8)
	for (let y = 0; y < height; y++) {
		const line = y * (stride + 1) + 1
		const filter = pixels[line - 1]
		if (filter > 4) throw new Error('Unknown PNG filter')
		for (let j = 0; j < stride; j++) {
			const left = j < bpp ? 0 : pixels[line + j - bpp]
			const above = y === 0 ? 0 : pixels[line + j - stride - 1]
			const diagonal = y === 0 || j < bpp ? 0 : pixels[line + j - stride - 1 - bpp]
			pixels[line + j] += filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >>> 1 : paeth(left, above, diagonal)
		}
		for (let x = 0; x < width; x++) {
			const out = (y * width + x) * 4
			const i = line + x * channels
			const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2]
			if (color === 3 && palette) {
				const idx = (pixels[line + (x * depth >>> 3)] >>> (8 - depth - (x * depth & 7))) & ((1 << depth) - 1)
				if (idx * 3 >= palette.length) throw new Error('Invalid PNG palette index')
				rgba.set(palette.subarray(idx * 3, idx * 3 + 3), out)
				rgba[out + 3] = transparency?.[idx] ?? 255
			} else if (color === 0 || color === 4) {
				rgba[out] = rgba[out + 1] = rgba[out + 2] = r
				rgba[out + 3] = color === 4 ? g : r === transparency?.[1] ? 0 : 255
			} else {
				rgba[out] = r; rgba[out + 1] = g; rgba[out + 2] = b
				rgba[out + 3] = color === 6 ? pixels[i + 3] : transparency && r === transparency[1] && g === transparency[3] && b === transparency[5] ? 0 : 255
			}
		}
	}
	return { width, height, rgba }
}

function chunk(type: string, data: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(data.length + 12)
	const view = new DataView(bytes.buffer)
	view.setUint32(0, data.length)
	bytes.set([...type].map((letter) => letter.charCodeAt(0)), 4)
	bytes.set(data, 8)
	view.setUint32(bytes.length - 4, crc(bytes.subarray(4, -4)))
	return bytes
}

export function encodePng({ width, height, rgba }: RgbaImage): Uint8Array {
	const header = new Uint8Array(13)
	const view = new DataView(header.buffer)
	view.setUint32(0, width); view.setUint32(4, height)
	header.set([8, 6], 8)
	const stride = width * 4
	const scanlines = new Uint8Array((stride + 1) * height)
	for (let y = 0; y < height; y++) scanlines.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
	return joinBytes([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', new Uint8Array(0))])
}
