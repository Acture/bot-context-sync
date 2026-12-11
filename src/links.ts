import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { isDirectDirectory, sameFile, statIfPresent, writeAtomically } from './local-file.ts'
import { syncBotAvatar, syncHostLogo } from './avatar-files.ts'
import type { RoleDef } from './config.ts'
import { windowsPathProblem } from './paths.ts'
import type { HostTag, MountEntry, MountResult, PruneResult } from './protocol.ts'

/** A bot's role id: a configured role, or (with no roles configured) the bot's own name. */
export type LogicalRole = string

const UNSAFE_DIR_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g

/**
 * Role of a bot that has no configured roles to match: its display name without a trailing
 * `@device` suffix, made safe as a folder name. Instances of the same bot on several devices
 * (`writer@host-a`, `writer@host-b`) therefore share one role.
 */
export function autoRoleId(botName: string): LogicalRole | null {
	const id = botName
		.replace(/@\s*[^@]*$/, '')
		.replace(UNSAFE_DIR_CHARS, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/[. ]+$/, '')
	return id.length > 0 && id !== '.' && id !== '..' ? id : null
}

/**
 * Match a bot display name to a role: the first configured role with a keyword in the name
 * (case-insensitive), or, when no roles are configured, the bot's own name (see autoRoleId).
 */
export function matchRoleFromName(botName: string, roles: readonly RoleDef[] = []): LogicalRole | null {
	if (roles.length === 0) {
		return autoRoleId(botName)
	}
	const name = botName.toLowerCase()
	// Offers use the safe role ID, not arbitrary fleet prose.
	const explicit = roles.find((role) => role.desiredOn !== undefined && autoRoleId(name) === role.id.toLowerCase())
	if (explicit) return explicit.id
	for (const role of roles) {
		if (role.keywords.some((k) => name.includes(k.toLowerCase()))) {
			return role.id
		}
	}
	return null
}

const HOST_FILE_TITLE = '# 本机身份（不入 Git）'
/** Bullet prefixes of generated identity files: current ones first, then those older versions wrote. */
const HOST_FILE_BULLETS = ['- 主机标识：', '- 本机独占写入：', '- 本机说明：', '- 本机特有能力：', '- 主备次序参考：'] as const

/**
 * Text of the `.host` file: the current device first, then the host tag, then the host-owned write
 * paths and the optional `hostDescription` setting.
 */
export function buildHostFileText(hostTag: HostTag, description = ''): string {
	const desc = description.replace(/\s+/g, ' ').trim()
	return [
		desc ? `当前设备：${hostTag}（${desc}）` : `当前设备：${hostTag}`,
		`hostTag: ${hostTag}`,
		'',
		HOST_FILE_TITLE,
		`${HOST_FILE_BULLETS[0]}\`${hostTag}\``,
		`${HOST_FILE_BULLETS[1]}\`shared/memory.${hostTag}.md\`、\`shared/log/YYYY-MM-DD-${hostTag}.md\``,
		...(desc ? [`${HOST_FILE_BULLETS[2]}${desc}`] : []),
		''
	].join('\n')
}

function asHostTag(value: string | undefined): HostTag | null {
	return value && /^[a-z0-9][a-z0-9-]*$/.test(value) ? value : null
}

/** Host tag named by a `.host` / `HOST.md` text: `hostTag:` line, then `当前设备：`, then legacy `主机标识：`. */
export function parseHostTagFromText(text: string): HostTag | null {
	const t = text.trimStart()
	return (
		asHostTag(/^hostTag:\s*([a-z0-9-]+)\s*$/m.exec(t)?.[1]) ??
		asHostTag(/^当前设备：\s*([a-z0-9-]+)/m.exec(t)?.[1]) ??
		asHostTag(/主机标识：`([a-z0-9-]+)`/.exec(t)?.[1])
	)
}

/**
 * True when `text` has the shape of a generated host identity file — by any plugin version or by the
 * old setup scripts (which used slightly different wording): an optional device header, the title
 * line, and only the known bullet lines, each at most once. BOM, CRLF and trailing spaces are
 * ignored. Any extra line (a note the user added) makes it user-edited.
 */
export function isGeneratedHostText(text: string): boolean {
	const lines = text
		.trimStart()
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((l) => l.trimEnd())
		.filter((l) => l.length > 0)
	let i = 0
	if (lines[i]?.startsWith('当前设备：')) i += 1
	if (lines[i]?.startsWith('hostTag:')) i += 1
	if (lines[i] !== HOST_FILE_TITLE) {
		return false
	}
	i += 1
	const seen = new Set<string>()
	for (; i < lines.length; i++) {
		const bullet = HOST_FILE_BULLETS.find((b) => lines[i].startsWith(b))
		if (!bullet || seen.has(bullet)) {
			return false
		}
		seen.add(bullet)
	}
	return seen.has(HOST_FILE_BULLETS[0])
}

/** Resolve a symlink/junction target to an absolute path, or null when `linkPath` is not a link. */
function readLinkTarget(linkPath: string): string | null {
	try {
		const stat = fs.lstatSync(linkPath)
		if (!stat.isSymbolicLink()) {
			return null
		}
		// Windows junctions may come back as `\\?\C:\...` and/or with a trailing separator.
		const raw = fs.readlinkSync(linkPath).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
		return path.resolve(path.dirname(linkPath), raw)
	} catch {
		return null
	}
}

function samePath(a: string, b: string): boolean {
	const norm = (p: string): string => {
		let resolved = path.resolve(p)
		try {
			resolved = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved))
		} catch {
			// A dangling target still has a lexical path.
		}
		return process.platform === 'win32' ? resolved.toLowerCase() : resolved
	}
	return norm(a) === norm(b)
}

function isInside(child: string, parent: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child))
	const relNorm = process.platform === 'win32' ? rel.toLowerCase() : rel
	return relNorm !== '..' && !relNorm.startsWith(`..${path.sep}`) && !path.isAbsolute(relNorm)
}

function pathsOverlap(a: string, b: string): boolean {
	const canonical = (p: string): string => {
		try {
			return fs.realpathSync.native(p)
		} catch (err) {
			const parent = path.dirname(p)
			if (parent === p || statIfPresent(p) || !(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) throw err
			return path.join(canonical(parent), path.basename(p))
		}
	}
	try {
		const aa = canonical(path.resolve(a)), bb = canonical(path.resolve(b))
		return isInside(aa, bb) || isInside(bb, aa)
	} catch {
		return true
	}
}

function isManagedSharedTarget(target: string, root: string, allowDeletedRole = false): boolean {
	const roles = path.join(root, 'bots')
	if (!isInside(target, roles)) return false
	try {
		if (!isDirectDirectory(root)) return false
		const stat = statIfPresent(target)
		if (stat === null) {
			return allowDeletedRole && !path.relative(roles, path.dirname(target)) &&
				!windowsPathProblem(path.basename(target)) && isDirectDirectory(roles)
		}
		const actualRoot = fs.realpathSync.native(root)
		const actual = fs.realpathSync.native(target)
		return stat.isDirectory() && !path.relative(path.join(actualRoot, path.relative(root, target)), actual)
	} catch {
		return false
	}
}

function avatarLogo(orcaRoot: string, repoDir: string, source: unknown, write: boolean): ReturnType<typeof syncHostLogo> {
	const hostDir = path.join(orcaRoot, HOST_FILE)
	try {
		if (!fs.existsSync(path.join(repoDir, '.git'))) return { kind: 'missing' }
		if (pathsOverlap(hostDir, repoDir)) return { kind: 'invalid' }
		return syncHostLogo(hostDir, repoDir, source, write)
	} catch {
		return { kind: 'invalid' }
	}
}

function isLinkPointingTo(linkPath: string, expectedTarget: string): boolean {
	const actual = readLinkTarget(linkPath)
	return actual !== null && samePath(actual, expectedTarget)
}

function ensureDirLink(linkPath: string, targetPath: string, platform: NodeJS.Platform, repoDir: string, createTarget: boolean, repair: boolean): void {
	if (!fs.existsSync(targetPath)) {
		if (!createTarget) throw new Error(`Shared role directory is missing: ${targetPath}`)
		fs.mkdirSync(targetPath, { recursive: true })
	}
	if (!fs.lstatSync(targetPath).isDirectory()) throw new Error(`Not a real shared directory: ${targetPath}`)
	if (fs.existsSync(linkPath) || isSymlinkPresent(linkPath)) {
		const stat = fs.lstatSync(linkPath)
		if (!stat.isSymbolicLink()) {
			throw new Error(`Refusing to replace non-symlink directory: ${linkPath}`)
		}
		if (isLinkPointingTo(linkPath, targetPath)) {
			return
		}
		const actual = readLinkTarget(linkPath)
		if (!repair || actual === null || !isManagedSharedTarget(actual, repoDir, path.basename(linkPath) === 'shared')) {
			throw new Error(`Refusing to replace unmanaged or mismatched link: ${linkPath}`)
		}
		removeLinkOnly(linkPath)
	}
	fs.symlinkSync(targetPath, linkPath, directoryLinkType(platform))
}

export function directoryLinkType(platform: NodeJS.Platform): fs.symlink.Type {
	return platform === 'win32' ? 'junction' : 'dir'
}

/** Remove a symlink/junction itself, never the directory it points to. Throws on a real directory. */
function removeLinkOnly(linkPath: string): void {
	const stat = fs.lstatSync(linkPath)
	if (!stat.isSymbolicLink()) {
		throw new Error(`Refusing to remove non-link path: ${linkPath}`)
	}
	try {
		fs.unlinkSync(linkPath)
	} catch (err) {
		// Some Windows setups report EPERM when unlinking a directory junction; rmdir removes the
		// reparse point without touching the target's contents.
		if (process.platform === 'win32') {
			fs.rmdirSync(linkPath)
		} else {
			throw err
		}
	}
}

function isSymlinkPresent(target: string): boolean {
	try {
		fs.lstatSync(target)
		return true
	} catch {
		return false
	}
}

export const HOST_FILE = '.host'
export const IDENTITY_FILE = 'identity.md'
export const LEGACY_HOST_FILE = 'HOST.md'
const HOST_MIGRATION = '.host.bot-context-sync-migration'

function hostRootForBot(dir: string): string | null {
	const parent = path.basename(path.dirname(dir))
	return (process.platform === 'win32' ? parent.toLowerCase() : parent) === 'bots' ? path.join(dir, '..', '..', HOST_FILE) : null
}

export function findHostFile(dir: string): string | null {
	return readHostIdentity(dir)?.path ?? null
}

export function readHostIdentity(dir: string, requireTag = false): { path: string; text: string } | null {
	const local = readLocalHostIdentity(dir, true)
	const root = hostRootForBot(dir)
	if (root && (local || requireTag)) {
		const authority = readLocalHostIdentity(path.dirname(root), true)
		if (authority && (!local || parseHostTagFromText(authority.text) !== parseHostTagFromText(local.text))) return authority
	}
	return local ?? (requireTag ? null : readLocalHostIdentity(dir, false))
}

function readLocalHostIdentity(dir: string, requireTag: boolean): { path: string; text: string } | null {
	const hidden = path.join(dir, HOST_FILE)
	const root = hostRootForBot(dir)
	const knownLink = root !== null && isLinkPointingTo(hidden, root)
	const actual = knownLink ? root : hidden
	const legacy = path.join(dir, LEGACY_HOST_FILE)
	for (const file of [path.join(hidden, IDENTITY_FILE), hidden, path.join(path.dirname(actual), HOST_MIGRATION), legacy]) {
		try {
			if (file === path.join(hidden, IDENTITY_FILE) && !isDirectDirectory(actual)) continue
			let source = file === hidden && knownLink ? actual : file
			if (file === legacy && root && fs.lstatSync(legacy).isSymbolicLink()) {
				const target = [root, path.join(path.dirname(root), LEGACY_HOST_FILE)].find((candidate) => isLinkPointingTo(legacy, candidate))
				if (!target) continue
				source = target
			}
			if (!fs.lstatSync(source).isFile()) continue
			const parent = fs.realpathSync.native(path.dirname(source))
			if (path.relative(path.join(parent, path.basename(source)), fs.realpathSync.native(source))) continue
			const text = fs.readFileSync(source, 'utf8')
			if (!(requireTag || file !== hidden && file !== legacy) || parseHostTagFromText(text)) return { path: file, text }
		} catch {
			// Try the compatible layout when a file is missing or unreadable.
		}
	}
	return null
}

/**
 * Remove a legacy `HOST.md` only when it was generated: a symlink to the plugin's own
 * `<orcaRoot>/HOST.md` or `<orcaRoot>/.host`, or a regular file that is a generated identity file
 * (see isGeneratedHostText). A HOST.md the user edited is kept. Returns the removed path, or null.
 */
function removeLegacyHostMd(dir: string, orcaRoot: string): string | null {
	const legacy = path.join(dir, LEGACY_HOST_FILE)
	if (samePath(dir, orcaRoot) && listBotDirs(orcaRoot).some((bot) => isLinkPointingTo(path.join(bot.botDir, LEGACY_HOST_FILE), legacy))) return null
	let stat: fs.Stats
	try {
		stat = fs.lstatSync(legacy)
	} catch {
		return null
	}
	if (stat.isSymbolicLink()) {
		const target = readLinkTarget(legacy)
		const ours =
			target !== null &&
			(samePath(target, path.join(orcaRoot, LEGACY_HOST_FILE)) || samePath(target, path.join(orcaRoot, HOST_FILE)))
		if (!ours) {
			return null
		}
		fs.unlinkSync(legacy)
		return legacy
	}
	if (!stat.isFile()) return null
	let text: string
	try {
		text = fs.readFileSync(legacy, 'utf8')
	} catch {
		return null
	}
	if (!isGeneratedHostText(text)) {
		return null
	}
	fs.unlinkSync(legacy)
	return legacy
}

function migrateHostFile(dir: string, root: boolean, mount?: { target: string; platform: NodeJS.Platform }): boolean {
	const hidden = path.join(dir, HOST_FILE)
	const backup = path.join(dir, HOST_MIGRATION)
	const identity = path.join(hidden, IDENTITY_FILE)
	const old = statIfPresent(hidden)
	let saved = statIfPresent(backup)
	if (old?.isFile()) {
		const text = fs.readFileSync(hidden, 'utf8')
		if (!parseHostTagFromText(text) || (!root && !isGeneratedHostText(text))) return false
		if (!saved) {
			fs.linkSync(hidden, backup)
			saved = fs.lstatSync(backup)
		}
		if (!saved.isFile() || !sameFile(old, saved) || !sameFile(old, fs.lstatSync(hidden))) throw new Error('Unrecognized .host migration backup')
		fs.unlinkSync(hidden)
	}
	if (!saved) return false
	const text = saved.isFile() ? fs.readFileSync(backup, 'utf8') : ''
	if (!parseHostTagFromText(text) || (!root && !isGeneratedHostText(text))) throw new Error('Unrecognized .host migration backup')
	const current = statIfPresent(hidden)
	if (mount && (!current || isLinkPointingTo(hidden, mount.target))) {
		const targetIdentity = path.join(mount.target, IDENTITY_FILE)
		const bytes = fs.readFileSync(backup)
		const targetBytes = fs.readFileSync(targetIdentity)
		if (bytes.length === targetBytes.length && bytes.every((byte, i) => byte === targetBytes[i])) {
			if (!current) fs.symlinkSync(path.resolve(mount.target), hidden, directoryLinkType(mount.platform))
			fs.unlinkSync(backup)
			return true
		}
	}
	if (!current) fs.mkdirSync(hidden)
	if (!isDirectDirectory(hidden)) throw new Error('Unsafe .host migration destination')
	const installed = statIfPresent(identity)
	if (!installed) fs.linkSync(backup, identity)
	else if (!installed.isFile() || !sameFile(installed, saved)) throw new Error('Existing identity retained alongside .host migration backup')
	fs.unlinkSync(backup)
	return true
}

function ensureRootIdentity(orcaRoot: string, hostText: string, description: string): boolean {
	const migrated = migrateHostFile(orcaRoot, true)
	const hidden = path.join(orcaRoot, HOST_FILE)
	if (!statIfPresent(hidden)) fs.mkdirSync(hidden)
	if (!isDirectDirectory(hidden)) throw new Error(`Refusing to replace unmanaged host path: ${hidden}`)
	const file = path.join(hidden, IDENTITY_FILE)
	const stat = statIfPresent(file)
	if (!stat) {
		writeAtomically(file, hostText, true)
		return true
	}
	if (!stat.isFile()) throw new Error(`Refusing to overwrite unmanaged host file: ${file}`)
	const previous = fs.readFileSync(file, 'utf8')
	if (!parseHostTagFromText(previous)) throw new Error(`Invalid host identity: ${file}`)
	if (migrated || previous === hostText || !isGeneratedHostText(previous)) return migrated
	const oldTag = parseHostTagFromText(previous)
	const newTag = parseHostTagFromText(hostText)
	const oldDescription = /^当前设备：\s*[a-z0-9-]+（(.*)）\s*$/m.exec(previous.trimStart())?.[1]
	if (oldTag === newTag && (!description || oldDescription === description.replace(/\s+/g, ' ').trim())) return false
	writeAtomically(file, hostText)
	return true
}

function ensureHostFile(botDir: string, rootHostPath: string, platform: NodeJS.Platform): boolean {
	const dst = path.join(botDir, HOST_FILE)
	if (migrateHostFile(botDir, false, { target: rootHostPath, platform })) return true
	const stat = statIfPresent(dst)
	if (stat) {
		if (stat.isDirectory() || stat.isFile()) return false
		if (!isLinkPointingTo(dst, rootHostPath)) return false
		try {
			if (fs.statSync(dst).isDirectory()) return false
		} catch {
			// A legacy file symlink may not open as a directory on Windows.
		}
		removeLinkOnly(dst)
	}
	fs.symlinkSync(path.resolve(rootHostPath), dst, directoryLinkType(platform))
	return true
}

/** Identity of a bot as read from its `bot.json`. */
export type BotIdentity = { id: string | null; botName: string; role: LogicalRole | null }

/** The device a bot runs on, and what decided it (see makeOwnership in hosts.ts). */
export type Ownership = {
	device: HostTag
	/**
	 * `id`: another device's manifest lists the bot's id. `name`: another device's manifest lists its
	 * display name in an entry without an id. `suffix`: its `@device` name suffix. `local`: this device.
	 * A `name` match is too weak to remove a link the bot already has.
	 */
	by: 'id' | 'name' | 'suffix' | 'local'
}

/** Which bot folders belong to this device. */
export type OwnershipOptions = {
	/** This device. When omitted, every bot folder counts as local (as in early versions). */
	hostTag?: HostTag
	/** The device a bot runs on and why; preferred over `ownerOf`. Defaults to `hostTag` for every bot. */
	ownershipOf?: (bot: BotIdentity) => Ownership
	/** The device a bot runs on (treated as a sure match). Defaults to `hostTag` for every bot. */
	ownerOf?: (bot: BotIdentity) => HostTag
	/** Bots that are never mounted or reported on this device (the `excludeBots` setting). */
	isExcluded?: (botName: string) => boolean
	/** Configured roles (the `roles` setting); empty or omitted means every bot is its own role. */
	roles?: readonly RoleDef[]
}

type BotDirInfo = {
	folder: string
	botDir: string
	id: string | null
	/** Display name from bot.json, or null when the folder has no readable bot.json (bot gone). */
	botName: string | null
	role: LogicalRole | null
}

/** List every folder under `<orcaRoot>/bots`, resolving its current bot name and role from bot.json. */
function listBotDirs(orcaRoot: string, roles: readonly RoleDef[] = []): BotDirInfo[] {
	const botsRoot = path.join(orcaRoot, 'bots')
	if (!isDirectDirectory(botsRoot)) {
		return []
	}
	const result: BotDirInfo[] = []
	for (const entry of fs.readdirSync(botsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) {
			continue
		}
		const botDir = path.join(botsRoot, entry.name)
		if (!isDirectDirectory(botDir)) continue
		let botName: string | null = null
		let id: string | null = null
		try {
			const botFile = path.join(botDir, 'bot.json')
			if (!fs.lstatSync(botFile).isFile()) continue
			const parsed = JSON.parse(fs.readFileSync(botFile, 'utf8')) as { name?: unknown; id?: unknown }
			botName = typeof parsed.name === 'string' && parsed.name.trim().length > 0 ? parsed.name : null
			id = typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : null
		} catch {
			// Missing or malformed bot.json: treat as a bot that no longer exists.
		}
		result.push({ folder: entry.name, botDir, id, botName, role: botName ? matchRoleFromName(botName, roles) : null })
	}
	return result.sort((a, b) => a.folder.localeCompare(b.folder))
}

/** Every bot in this Orca's `bots` folder that has a name, whatever its role or device. */
export function listBots(orcaRoot: string): { folder: string; id: string | null; botName: string }[] {
	return listBotDirs(orcaRoot).flatMap((b) => (b.botName === null ? [] : [{ folder: b.folder, id: b.id, botName: b.botName }]))
}

type Placement = { kind: 'local' } | { kind: 'other-device'; device: HostTag; by: Ownership['by'] } | { kind: 'excluded' }

/** Where a bot that exists (has a name) belongs from this device's point of view. */
function placeBot(bot: BotDirInfo & { botName: string }, options: OwnershipOptions): Placement {
	if (options.isExcluded?.(bot.botName)) {
		return { kind: 'excluded' }
	}
	if (!options.hostTag || (!options.ownershipOf && !options.ownerOf)) {
		return { kind: 'local' }
	}
	const identity = { id: bot.id, botName: bot.botName, role: bot.role }
	const owner: Ownership = options.ownershipOf
		? options.ownershipOf(identity)
		: { device: options.ownerOf!(identity), by: 'id' }
	return owner.device === options.hostTag ? { kind: 'local' } : { kind: 'other-device', device: owner.device, by: owner.by }
}

/**
 * Links removed without being asked: those of excluded bots and of bots surely running elsewhere.
 * A bot placed elsewhere only because another device lists the same display name keeps its link.
 */
function removedAutomatically(s: StaleLink): boolean {
	return s.reason === 'excluded' || (s.reason === 'other-device' && s.by !== 'name')
}

/** Links removed when asked (Remove Stale Links, `pruneStaleLinks`): all stale links but name-only matches. */
function removedOnRequest(s: StaleLink): boolean {
	return !(s.reason === 'other-device' && s.by === 'name')
}

/**
 * Refuse a link target that is (or sits under) a symlink inside the shared repository: git checks a
 * committed symlink out as one, and it could point anywhere on this computer.
 */
function assertNoSymlinkBetween(repoDir: string, target: string): void {
	let current = path.resolve(repoDir)
	if (!isInside(target, current) || fs.lstatSync(current).isSymbolicLink()) throw new Error('Unsafe shared repository path')
	for (const part of path.relative(current, path.resolve(target)).split(/[\\/]/).filter(Boolean)) {
		current = path.join(current, part)
		let isLink = false
		try {
			isLink = fs.lstatSync(current).isSymbolicLink()
		} catch {
			return // does not exist yet: created as a real folder
		}
		if (isLink) {
			throw new Error(`refusing to link to ${target}: ${current} is a symlink in the shared repository`)
		}
	}
}

type ActiveBot = { folder: string; botDir: string; id: string | null; botName: string; role: LogicalRole }

/** Bots that exist (bot.json with a name), match one of the logical roles, and run on this device. */
function scanBotDirs(orcaRoot: string, options: OwnershipOptions = {}): ActiveBot[] {
	return listBotDirs(orcaRoot, options.roles).filter(
		(b): b is ActiveBot => b.botName !== null && b.role !== null && placeBot(b as ActiveBot, options).kind === 'local'
	)
}

/** A role bot in this Orca's list that runs on another (paired) device: never mounted here. */
export type PairedBot = { id: string | null; folder: string; botName: string; role: LogicalRole; device: HostTag }

function scanPairedBots(orcaRoot: string, options: OwnershipOptions): PairedBot[] {
	const paired: PairedBot[] = []
	for (const b of listBotDirs(orcaRoot, options.roles)) {
		if (b.botName === null || b.role === null) {
			continue
		}
		const place = placeBot(b as ActiveBot, options)
		if (place.kind === 'other-device') {
			paired.push({ id: b.id, folder: b.folder, botName: b.botName, role: b.role, device: place.device })
		}
	}
	return paired
}

const MANAGED_LINK_NAMES = ['shared', 'shared-fleet'] as const

/** Roles whose bots also get `shared-fleet` → `bots/` (the `fleet` flag in the `roles` setting). */
function isFleetRole(role: LogicalRole | null, roles: readonly RoleDef[] | undefined): boolean {
	return role !== null && (roles ?? []).some((r) => r.id === role && r.fleet === true)
}

function expectedLinkTarget(
	bot: BotDirInfo,
	linkName: (typeof MANAGED_LINK_NAMES)[number],
	repoDir: string,
	roles: readonly RoleDef[] | undefined
): string | null {
	if (!bot.botName || !bot.role) {
		return null
	}
	if (linkName === 'shared') {
		return path.join(repoDir, 'bots', bot.role)
	}
	return isFleetRole(bot.role, roles) ? path.join(repoDir, 'bots') : null
}

export type StaleLinkReason = 'removed' | 'no-role' | 'other-device' | 'excluded'

export type StaleLink = {
	folder: string
	botName: string | null
	link: string
	target: string
	reason: StaleLinkReason
	/** For `other-device`: the device the bot runs on. */
	device?: HostTag
	/** For `other-device`: what placed the bot there. */
	by?: Ownership['by']
}

/**
 * Find `shared` / `shared-fleet` links that point into the shared repo from bot folders whose bot no
 * longer exists, no longer maps to the role the link points at, runs on another device, or is
 * excluded on this device. Only links are reported; real directories are never considered.
 */
export function findStaleLinks(options: { orcaRoot?: string; repoDir: string } & OwnershipOptions): StaleLink[] {
	const orcaRoot = options.orcaRoot ?? path.join(os.homedir(), '.orca')
	const stale: StaleLink[] = []
	for (const bot of listBotDirs(orcaRoot, options.roles)) {
		if (pathsOverlap(bot.botDir, options.repoDir)) continue
		const place = bot.botName !== null ? placeBot(bot as BotDirInfo & { botName: string }, options) : null
		for (const name of MANAGED_LINK_NAMES) {
			const linkPath = path.join(bot.botDir, name)
			const target = readLinkTarget(linkPath)
			if (target === null || !isManagedSharedTarget(target, options.repoDir)) {
				continue
			}
			if (place && place.kind !== 'local') {
				stale.push({
					folder: bot.folder,
					botName: bot.botName,
					link: linkPath,
					target,
					reason: place.kind,
					...(place.kind === 'other-device' ? { device: place.device, by: place.by } : {})
				})
				continue
			}
			const expected = expectedLinkTarget(bot, name, options.repoDir, options.roles)
			// A matching bot with a mis-pointed link is repaired by mountBotLinks; only report links whose
			// bot no longer wants that link at all.
			if (expected !== null) {
				continue
			}
			stale.push({ folder: bot.folder, botName: bot.botName, link: linkPath, target, reason: bot.botName ? 'no-role' : 'removed' })
		}
	}
	return stale
}

function removeLinks(entries: readonly StaleLink[], repoDir: string, errors: string[]): string[] {
	const removed: string[] = []
	for (const entry of entries) {
		try {
			if (pathsOverlap(path.dirname(entry.link), repoDir) || !isLinkPointingTo(entry.link, entry.target) || !isManagedSharedTarget(entry.target, repoDir)) continue
			removeLinkOnly(entry.link)
			removed.push(entry.link)
		} catch (err) {
			errors.push(`${entry.folder}: ${err instanceof Error ? err.message : String(err)}`)
		}
	}
	return removed
}

/**
 * Remove stale `shared` / `shared-fleet` links (see findStaleLinks). Only the link itself is removed;
 * a real directory with the same name is never touched. With `dryRun` nothing is removed.
 */
export function pruneStaleLinks(
	options: { orcaRoot?: string; repoDir: string; dryRun?: boolean } & OwnershipOptions
): PruneResult {
	const stale = findStaleLinks(options).filter(removedOnRequest)
	const errors: string[] = []
	const removed = options.dryRun ? [] : removeLinks(stale, options.repoDir, errors)
	return { stale: stale.map((s) => s.link), removed, errors, dryRun: options.dryRun === true }
}

function describeStale(s: StaleLink): string {
	switch (s.reason) {
		case 'other-device':
			return s.by === 'name'
				? `link to the shared repo from "${s.botName}", a name ${s.device}'s manifest lists without a bot id; left in place (update the plugin on ${s.device}, or rename one of the bots): ${s.link}`
				: `link to the shared repo from "${s.botName}", a bot of ${s.device}: ${s.link}`
		case 'excluded':
			return `link to the shared repo from excluded bot "${s.botName}": ${s.link}`
		case 'no-role':
			return `stale link (bot "${s.botName}" has no role): ${s.link}`
		default:
			return `stale link (bot removed): ${s.link}`
	}
}

function hostFileState(botDir: string, orcaRoot: string): Pick<MountEntry, 'hostMdLinked' | 'hostFileOk' | 'legacyHostFile' | 'error'> {
	const identity = readLocalHostIdentity(botDir, true)
	const authority = readLocalHostIdentity(orcaRoot, true)
	const tag = identity && parseHostTagFromText(identity.text)
	const expected = authority && parseHostTagFromText(authority.text)
	const error = tag && expected && tag !== expected ? `Bot identity ${tag} does not match this device (${expected}); using the device identity` : null
	const hidden = path.join(botDir, HOST_FILE)
	const hostFileOk = !error && (identity?.path === hidden || identity?.path === path.join(hidden, IDENTITY_FILE))
	const legacyHostFile = isSymlinkPresent(path.join(botDir, LEGACY_HOST_FILE))
	return { hostMdLinked: hostFileOk || legacyHostFile, hostFileOk, legacyHostFile, ...(error ? { error } : {}) }
}

/** Inspect local mounts; only an explicit avatar write pass can modify files. */
export function inspectBotLinks(
	options: { orcaRoot?: string; repoDir: string; avatars?: { logoPath: unknown; write: boolean } } & OwnershipOptions
): { mounts: MountEntry[]; errors: string[]; paired: PairedBot[] } {
	const orcaRoot = options.orcaRoot ?? path.join(os.homedir(), '.orca')
	const mounts: MountEntry[] = []
	const avatarOptions = options.avatars
	const logo = avatarOptions && avatarLogo(orcaRoot, options.repoDir, avatarOptions.logoPath, avatarOptions.write)
	for (const bot of scanBotDirs(orcaRoot, options)) {
		const expectedShared = path.join(options.repoDir, 'bots', bot.role)
		const sharedLinked = isLinkPointingTo(path.join(bot.botDir, 'shared'), expectedShared)
		const hostState = hostFileState(bot.botDir, orcaRoot)
		mounts.push({
			folder: bot.folder,
			id: bot.id ?? undefined,
			botName: bot.botName,
			role: bot.role,
			sharedLinked,
			...hostState,
			...(logo && avatarOptions ? { avatar: syncBotAvatar({ ...bot, repoDir: options.repoDir, sharedLinked: sharedLinked && !pathsOverlap(bot.botDir, options.repoDir) }, logo, avatarOptions.write) } : {}),
			healthy: sharedLinked && hostState.hostFileOk === true
		})
	}
	const errors = [...mounts.flatMap((mount) => mount.error ? [`${mount.folder}: ${mount.error}`] : []), ...findStaleLinks({ ...options, orcaRoot }).map(describeStale)]
	return { mounts, errors, paired: scanPairedBots(orcaRoot, options) }
}

export type HostFileSyncResult = {
	/** Files and links created or rewritten (empty when everything was already right). */
	written: string[]
	/** Generated legacy `HOST.md` files removed. */
	legacyRemoved: string[]
	/** `HOST.md` files kept because the user edited them. */
	legacyKept: string[]
	/** `shared` / `shared-fleet` links removed from bots of other devices or excluded bots. */
	linksRemoved: string[]
	errors: string[]
}

/**
 * Idempotent background migration, run on worker start and after every sync: make sure
 * `<orcaRoot>/.host` and the `.host` of each of this device's bot folders carry the current text,
 * remove generated legacy `HOST.md` files (a user-edited one is kept and reported), and remove
 * shared-repo links from foreign/excluded folders in legacy migration mode. With `autoLink`, only
 * creates missing links for existing local role directories and never changes foreign folders.
 */
export function ensureHostFiles(
	options: {
		orcaRoot?: string
		repoDir?: string
		hostTag: HostTag
		/** The `hostDescription` setting, written into `.host`. */
		hostDescription?: string
		platform?: NodeJS.Platform
		/** Auto-link existing targets without removing links from excluded/paired bot folders. */
		autoLink?: boolean
	} & Omit<OwnershipOptions, 'hostTag'>
): HostFileSyncResult {
	const orcaRoot = options.orcaRoot ?? path.join(os.homedir(), '.orca')
	const platform = options.platform ?? process.platform
	const ownership: OwnershipOptions = { ...options }
	const result: HostFileSyncResult = { written: [], legacyRemoved: [], legacyKept: [], linksRemoved: [], errors: [] }
	const rootHostPath = path.join(orcaRoot, HOST_FILE)
	const hostText = buildHostFileText(options.hostTag, options.hostDescription)
	try {
		if (options.repoDir && pathsOverlap(rootHostPath, options.repoDir)) throw new Error('Host data must stay outside the shared clone')
		fs.mkdirSync(orcaRoot, { recursive: true })
		if (ensureRootIdentity(orcaRoot, hostText, options.hostDescription ?? '')) {
			result.written.push(path.join(rootHostPath, IDENTITY_FILE))
		}
	} catch (err) {
		result.errors.push(`${rootHostPath}: ${err instanceof Error ? err.message : String(err)}`)
		return result
	}

	for (const bot of listBotDirs(orcaRoot, options.roles)) {
		if (bot.botName === null || placeBot(bot as BotDirInfo & { botName: string }, ownership).kind !== 'local') {
			continue
		}
		const legacyPath = path.join(bot.botDir, LEGACY_HOST_FILE)
		// Role bots always get `.host`; other local bots only when they already carry an identity file.
		if (bot.role === null && findHostFile(bot.botDir) === null && !isSymlinkPresent(legacyPath)) {
			continue
		}
		try {
			if (options.repoDir && pathsOverlap(bot.botDir, options.repoDir)) throw new Error('Bot must stay outside the shared clone')
			if (ensureHostFile(bot.botDir, rootHostPath, platform)) {
				result.written.push(path.join(bot.botDir, HOST_FILE))
			}
			const removed = hostFileState(bot.botDir, orcaRoot).hostFileOk ? removeLegacyHostMd(bot.botDir, orcaRoot) : null
			if (removed) {
				result.legacyRemoved.push(removed)
			} else if (isSymlinkPresent(legacyPath)) {
				result.legacyKept.push(legacyPath)
			}
		} catch (err) {
			result.errors.push(`${bot.folder}: ${err instanceof Error ? err.message : String(err)}`)
		}
		if (options.autoLink && options.repoDir && bot.role && !pathsOverlap(bot.botDir, options.repoDir) && fs.existsSync(path.join(options.repoDir, '.git'))) {
			try {
				const roleDir = path.join(options.repoDir, 'bots', bot.role)
				if (windowsPathProblem(`bots/${bot.role}`)) throw new Error('Role folder name is not cross-platform safe')
				assertNoSymlinkBetween(options.repoDir, roleDir)
				ensureDirLink(path.join(bot.botDir, 'shared'), roleDir, platform, options.repoDir, false, false)
				if (isFleetRole(bot.role, options.roles)) ensureDirLink(path.join(bot.botDir, 'shared-fleet'), path.join(options.repoDir, 'bots'), platform, options.repoDir, false, false)
			} catch (err) {
				result.errors.push(`${bot.folder}: ${err instanceof Error ? err.message : String(err)}`)
			}
		}
	}

	try {
		const removedRoot = removeLegacyHostMd(orcaRoot, orcaRoot)
		if (removedRoot) {
			result.legacyRemoved.push(removedRoot)
		} else if (isSymlinkPresent(path.join(orcaRoot, LEGACY_HOST_FILE))) {
			result.legacyKept.push(path.join(orcaRoot, LEGACY_HOST_FILE))
		}
	} catch (err) {
		result.errors.push(`${orcaRoot}: ${err instanceof Error ? err.message : String(err)}`)
	}

	if (options.repoDir && !options.autoLink) {
		const foreign = findStaleLinks({ ...ownership, orcaRoot, repoDir: options.repoDir }).filter(removedAutomatically)
		result.linksRemoved = removeLinks(foreign, options.repoDir, result.errors)
	}
	return result
}

/**
 * Create or repair `shared` links and `.host` files for this device's bots that currently exist and
 * match a role. Links in folders of bots of other devices (or excluded bots) are removed. With
 * `pruneStale`, also remove links left behind in folders of removed/renamed bots. Legacy `HOST.md`
 * files are removed once `.host` is written, but only when they were generated.
 */
export function mountBotLinks(
	options: {
		orcaRoot?: string
		repoDir: string
		hostTag: HostTag
		hostDescription?: string
		platform?: NodeJS.Platform
		pruneStale?: boolean
		pullOnly?: boolean
		logoPath?: unknown
	} & Omit<OwnershipOptions, 'hostTag'>
): MountResult {
	const orcaRoot = options.orcaRoot ?? path.join(os.homedir(), '.orca')
	const platform = options.platform ?? process.platform
	const ownership: OwnershipOptions = { ...options }
	const rootHostPath = path.join(orcaRoot, HOST_FILE)
	const hostText = buildHostFileText(options.hostTag, options.hostDescription)
	try {
		if (pathsOverlap(rootHostPath, options.repoDir)) throw new Error('Host data must stay outside the shared clone')
		fs.mkdirSync(orcaRoot, { recursive: true })
		ensureRootIdentity(orcaRoot, hostText, options.hostDescription ?? '')
	} catch (err) {
		return { hostTag: options.hostTag, mounted: [], errors: [(err as Error).message] }
	}
	const legacyRemoved: string[] = []

	const bots = scanBotDirs(orcaRoot, ownership)
	const mounted: MountEntry[] = []
	const errors: string[] = []
	// Never create folders inside a repo that has not been cloned yet: that would make the later
	// clone fail because the destination is no longer empty.
	const repoReady = fs.existsSync(path.join(options.repoDir, '.git'))
	const logo = avatarLogo(orcaRoot, options.repoDir, options.logoPath, repoReady)

	for (const bot of bots) {
		const roleDir = path.join(options.repoDir, 'bots', bot.role)
		const sharedPath = path.join(bot.botDir, 'shared')
		try {
			if (!repoReady) {
				throw new Error(`shared repository not cloned yet at ${options.repoDir}; run Sync Now first`)
			}
			if (pathsOverlap(bot.botDir, options.repoDir)) throw new Error('Bot must stay outside the shared clone')
			assertNoSymlinkBetween(options.repoDir, roleDir)
			if (windowsPathProblem(`bots/${bot.role}`)) throw new Error('Role folder name is not cross-platform safe')
			ensureDirLink(sharedPath, roleDir, platform, options.repoDir, !options.pullOnly, true)
			if (isFleetRole(bot.role, options.roles)) {
				ensureDirLink(path.join(bot.botDir, 'shared-fleet'), path.join(options.repoDir, 'bots'), platform, options.repoDir, !options.pullOnly, true)
			}
			ensureHostFile(bot.botDir, rootHostPath, platform)
			const hostState = hostFileState(bot.botDir, orcaRoot)
			if (hostState.error) errors.push(`${bot.folder}: ${hostState.error}`)
			const removedLegacy = hostState.hostFileOk ? removeLegacyHostMd(bot.botDir, orcaRoot) : null
			if (removedLegacy) {
				legacyRemoved.push(removedLegacy)
			}
			mounted.push({
				folder: bot.folder,
				id: bot.id ?? undefined,
				botName: bot.botName,
				role: bot.role,
				sharedLinked: true,
				...hostState,
				avatar: syncBotAvatar({ ...bot, repoDir: options.repoDir, sharedLinked: true }, logo, true),
				healthy: hostState.hostFileOk === true
			})
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err)
			errors.push(`${bot.folder}: ${msg}`)
			mounted.push({
				folder: bot.folder,
				id: bot.id ?? undefined,
				botName: bot.botName,
				role: bot.role,
				sharedLinked: isLinkPointingTo(sharedPath, roleDir),
				...hostFileState(bot.botDir, orcaRoot),
				avatar: { status: 'skipped', path: path.join(bot.botDir, 'avatar.png') },
				healthy: false,
				error: msg
			})
		}
	}

	// Root legacy file last, after bot-level links to it are gone.
	try {
		const removedRoot = removeLegacyHostMd(orcaRoot, orcaRoot)
		if (removedRoot) {
			legacyRemoved.push(removedRoot)
		}
	} catch (err) {
		errors.push(`${orcaRoot}: ${err instanceof Error ? err.message : String(err)}`)
	}

	const stale = findStaleLinks({ ...ownership, orcaRoot, repoDir: options.repoDir })
	const pruned = removeLinks(
		stale.filter((s) => (options.pruneStale ? removedOnRequest(s) : removedAutomatically(s))),
		options.repoDir,
		errors
	)

	return { hostTag: options.hostTag, mounted, errors, pruned, legacyHostFilesRemoved: legacyRemoved }
}
