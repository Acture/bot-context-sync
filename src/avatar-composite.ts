import type { RgbaImage } from './avatar-png.ts'

export const AVATAR_ALGORITHM = 'v1-512-badge160-shadow'
const SIZE = 512
const BADGE = 160
const X = 378 - BADGE / 2
const Y = 380 - BADGE / 2
const BLUR = 12
const OFFSET_Y = 4

function resamplingWeights(src: number, dst: number): { pixel: number; weight: number }[][] {
	const ratio = src / dst
	return Array.from({ length: dst }, (_, i) => {
		if (ratio <= 1) {
			const center = Math.min(src - 1, Math.max(0, (i + .5) * ratio - .5))
			const left = Math.floor(center), fraction = center - left
			return fraction ? [{ pixel: left, weight: 1 - fraction }, { pixel: left + 1, weight: fraction }] : [{ pixel: left, weight: 1 }]
		}
		const start = i * ratio, end = Math.min(src, (i + 1) * ratio)
		const taps = []
		for (let p = Math.floor(start); p < end; p++) {
			taps.push({ pixel: p, weight: (Math.min(end, p + 1) - Math.max(start, p)) / ratio })
		}
		return taps
	})
}

// Premultiply before bilinear enlargement or area averaging so hidden RGB never bleeds into edges.
function fit(source: RgbaImage, box: number): Float32Array {
	const out = new Float32Array(box * box * 4)
	const scale = Math.min(box / source.width, box / source.height)
	const width = Math.max(1, Math.round(source.width * scale)), height = Math.max(1, Math.round(source.height * scale))
	const left = Math.floor((box - width) / 2), top = Math.floor((box - height) / 2)
	const horizontal = new Float32Array(width * source.height * 4)
	const xs = resamplingWeights(source.width, width), ys = resamplingWeights(source.height, height)
	for (let y = 0; y < source.height; y++) for (let x = 0; x < width; x++) {
		const dst = (y * width + x) * 4
		for (const { pixel, weight } of xs[x]) {
			const src = (y * source.width + pixel) * 4
			const alpha = source.rgba[src + 3] * weight / 255
			for (let c = 0; c < 3; c++) horizontal[dst + c] += source.rgba[src + c] * alpha
			horizontal[dst + 3] += alpha
		}
	}
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
		const dst = ((y + top) * box + x + left) * 4
		for (const { pixel, weight } of ys[y]) {
			const src = (pixel * width + x) * 4
			for (let c = 0; c < 4; c++) out[dst + c] += horizontal[src + c] * weight
		}
	}
	return out
}

function shadowMask(badge: Float32Array): Float32Array {
	const span = BADGE + 2 * BLUR
	const weights = Array.from({ length: 2 * BLUR + 1 }, (_, i) => Math.exp(-((i - BLUR) ** 2) / 50))
	const sum = weights.reduce((a, b) => a + b, 0)
	const horizontal = new Float32Array(span * BADGE)
	const vertical = new Float32Array(span * span)
	for (let y = 0; y < BADGE; y++) for (let x = 0; x < BADGE; x++) {
		const alpha = badge[(y * BADGE + x) * 4 + 3] / sum
		for (let i = 0; i < weights.length; i++) horizontal[y * span + x + i] += alpha * weights[i]
	}
	for (let y = 0; y < BADGE; y++) for (let x = 0; x < span; x++) {
		const alpha = horizontal[y * span + x] * .5 / sum
		for (let i = 0; i < weights.length; i++) vertical[(y + i) * span + x] += alpha * weights[i]
	}
	return vertical
}

export function composeAvatar(base: RgbaImage, logo?: RgbaImage): RgbaImage {
	const merged = fit(base, SIZE)
	if (logo) {
		const badge = fit(logo, BADGE)
		const mask = shadowMask(badge)
		const span = BADGE + 2 * BLUR
		for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
			const alpha = mask[y * span + x]
			const dst = ((Y - BLUR + OFFSET_Y + y) * SIZE + X - BLUR + x) * 4
			for (let c = 0; c < 3; c++) merged[dst + c] = 16 * alpha + merged[dst + c] * (1 - alpha)
			merged[dst + 3] = alpha + merged[dst + 3] * (1 - alpha)
		}
		for (let y = 0; y < BADGE; y++) for (let x = 0; x < BADGE; x++) {
			const src = (y * BADGE + x) * 4, dst = ((Y + y) * SIZE + X + x) * 4
			const inv = 1 - badge[src + 3]
			for (let c = 0; c < 4; c++) merged[dst + c] = badge[src + c] + merged[dst + c] * inv
		}
	}
	const rgba = new Uint8ClampedArray(merged.length)
	for (let i = 0; i < merged.length; i += 4) {
		const a = merged[i + 3]
		rgba[i + 3] = a * 255
		if (rgba[i + 3]) for (let c = 0; c < 3; c++) rgba[i + c] = merged[i + c] / a
	}
	return { width: SIZE, height: SIZE, rgba: new Uint8Array(rgba.buffer) }
}
