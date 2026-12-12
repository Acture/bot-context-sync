declare namespace NodeJS {
	type Platform = 'aix' | 'darwin' | 'freebsd' | 'linux' | 'openbsd' | 'sunos' | 'win32'
	type ProcessEnv = Record<string, string | undefined>
	interface Timeout {
		unref?(): this
	}
}

declare const process: {
	kill(pid: number, signal: number): boolean
	readonly platform: NodeJS.Platform
	readonly pid: number
	readonly execPath: string
	readonly env: NodeJS.ProcessEnv
}

declare function setInterval(handler: () => void, timeout?: number): NodeJS.Timeout
declare function clearInterval(id: NodeJS.Timeout | null | undefined): void
declare function setTimeout(handler: () => void, timeout?: number): NodeJS.Timeout
declare function clearTimeout(id: NodeJS.Timeout | null | undefined): void
declare function setImmediate(handler: (...args: never[]) => void): unknown

interface ImportMeta {
	url: string
}

declare module 'node:url' {
	export function fileURLToPath(url: string): string
	export function pathToFileURL(path: string): { href: string }
}

declare module 'node:os' {
	export function homedir(): string
	export function hostname(): string
	export function tmpdir(): string
}

declare module 'node:net' {
	export function createConnection(options: { host: string; port: number }): {
		destroy(): void
		setTimeout(ms: number, callback: () => void): void
		once(event: 'connect' | 'error', callback: () => void): void
	}
}

declare module 'node:path' {
	export const sep: string
	export function join(...paths: string[]): string
	export function resolve(...paths: string[]): string
	export function dirname(p: string): string
	export function relative(from: string, to: string): string
	export function isAbsolute(p: string): boolean
	export function basename(p: string): string
	export function parse(p: string): { root: string; dir: string; base: string; ext: string; name: string }
	export const win32: {
		join(...paths: string[]): string
		parse(p: string): { root: string; dir: string; base: string; ext: string; name: string }
	}
}

declare module 'node:fs' {
	export function realpathSync(p: string): string
	export namespace realpathSync {
		export function native(p: string): string
	}
	export type Dirent = {
		readonly name: string
		isDirectory(): boolean
	}
	export type Stats = {
		readonly mtimeMs: number
		readonly ctimeMs: number
		readonly size: number
		readonly dev: number
		readonly ino: number
		isSymbolicLink(): boolean
		isFile(): boolean
		isDirectory(): boolean
	}
	export function openSync(p: string, flags: string): number
	export function fstatSync(fd: number): Stats
	export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number
	export function closeSync(fd: number): void
	export function chmodSync(p: string, mode: number): void
	export function utimesSync(p: string, atime: number, mtime: number): void
	export namespace symlink {
		export type Type = 'dir' | 'file' | 'junction'
	}
	export function existsSync(p: string): boolean
	export function lstatSync(p: string): Stats
	export function statSync(p: string): Stats
	export function readlinkSync(p: string): string
	export function symlinkSync(target: string, p: string, type?: symlink.Type): void
	export function unlinkSync(p: string): void
	export function linkSync(oldPath: string, newPath: string): void
	export function copyFileSync(source: string, destination: string): void
	export function rmSync(p: string, opts?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }): void
	export function mkdirSync(p: string, opts?: { recursive?: boolean }): string | undefined
	export function mkdtempSync(prefix: string): string
	export function readdirSync(p: string, opts: { withFileTypes: true }): Dirent[]
	export function readdirSync(p: string): string[]
	export function readdirSync(p: string): string[]
	export function renameSync(oldPath: string, newPath: string): void
	export function rmdirSync(p: string): void
	export function readFileSync(p: string, encoding: 'utf8'): string
	export function readFileSync(p: string): Uint8Array
	export function writeFileSync(p: string, data: string | Uint8Array, opts?: 'utf8' | { flag?: string }): void
}

declare module 'node:child_process' {
	export type ExecFileOptions = {
		cwd?: string
		env?: NodeJS.ProcessEnv
		timeout?: number
		maxBuffer?: number
		encoding?: 'latin1' | 'utf8'
		windowsHide?: boolean
		/** Run through the platform shell (tests check how a shell reads a command line). */
		shell?: boolean | string
	}
	export type ChildProcess = {
		readonly stdin: { end(data?: string): void } | null
	}
	export function execFile(
		file: string,
		args: readonly string[],
		options: ExecFileOptions,
		callback: (error: Error | null, stdout: string, stderr: string) => void
	): ChildProcess
}

declare module 'node:crypto' {
	export interface Hash {
		update(data: string | Uint8Array): Hash
		digest(encoding: 'hex'): string
	}
	export function createHash(algorithm: 'sha256'): Hash
	export function randomUUID(): string
}

declare module 'node:zlib' {
	export function deflateSync(buffer: Uint8Array): Uint8Array
	export function inflateSync(buffer: Uint8Array, options: { maxOutputLength: number; info: true }): {
		buffer: Uint8Array
		engine: { bytesWritten: number }
	}
}

declare module 'node:util' {
	export function promisify<TArgs extends readonly unknown[], TRes>(
		fn: (...args: [...TArgs, (err: Error | null, ...res: unknown[]) => void]) => void
	): (...args: TArgs) => Promise<{ stdout: string; stderr: string }>
}
