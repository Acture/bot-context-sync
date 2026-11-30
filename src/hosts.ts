import * as fs from 'node:fs'
import * as path from 'node:path'
import { slugifyHostTag, type DeviceConfig, type RoleDef } from './config.ts'
import { HOST_FILE, parseHostTagFromText, type BotIdentity, type Ownership, type PairedBot } from './links.ts'
import type { HostTag, MountEntry, RoleGroup, RosterRow, ThisDevice } from './protocol.ts'

export type FleetOptions = {
	/** This device. */
	hostTag: HostTag
	/** The `devices` setting: fixed rows in order, and suffix aliases. */
	devices?: DeviceConfig
}

const NO_DEVICES: DeviceConfig = { order: [], aliases: {} }

/**
 * Devices shown under every role, in order: the `devices` setting first, then every other device
 * that reported a manifest and this device, alphabetically.
 */
export function deviceOrder(fleet: FleetOptions, manifests: ManifestSet): HostTag[] {
	const configured = (fleet.devices ?? NO_DEVICES).order
	const rest = [...new Set([...Object.keys(manifests), fleet.hostTag])].filter((t) => !configured.includes(t)).sort()
	return [...configured, ...rest]
}

// ---- manifests: hosts/<hostTag>.json in the shared repo -----------------------------------

/** One of a host's own bots, as that host reports it. */
export type ManifestBot = {
	id?: string
	botName: string
	role: string
	folder: string
	sharedLinked: boolean
	hostFile: boolean
	legacyHostFile: boolean
	healthy: boolean
}

export type HostManifest = {
	version: 1
	hostTag: HostTag
	/** ISO time of the last content change. */
	updatedAt: string
	bots: ManifestBot[]
}

export type ManifestSet = Partial<Record<HostTag, HostManifest>>

export function manifestRelPath(hostTag: HostTag): string {
	return `hosts/${hostTag}.json`
}

export function manifestPath(repoDir: string, hostTag: HostTag): string {
	return path.join(repoDir, 'hosts', `${hostTag}.json`)
}

/** This host's manifest entries, built from its own (local) mounts, in a stable order. */
export function manifestBotsFrom(mounts: readonly MountEntry[]): ManifestBot[] {
	return mounts
		.map((m) => ({
			...(m.id ? { id: m.id } : {}),
			botName: m.botName,
			role: m.role,
			folder: m.folder,
			sharedLinked: m.sharedLinked,
			hostFile: m.hostFileOk ?? m.hostMdLinked,
			legacyHostFile: m.legacyHostFile ?? false,
			healthy: m.healthy
		}))
		.sort((a, b) => a.role.localeCompare(b.role) || a.botName.localeCompare(b.botName))
}

function parseManifest(raw: unknown, hostTag: HostTag): HostManifest | null {
	if (!raw || typeof raw !== 'object') {
		return null
	}
	const obj = raw as Record<string, unknown>
	if (obj.hostTag !== hostTag || !Array.isArray(obj.bots)) {
		return null
	}
	const bots: ManifestBot[] = []
	for (const b of obj.bots) {
		if (!b || typeof b !== 'object') continue
		const e = b as Record<string, unknown>
		if (typeof e.botName !== 'string' || typeof e.role !== 'string') continue
		bots.push({
			...(typeof e.id === 'string' && e.id.length > 0 ? { id: e.id } : {}),
			botName: e.botName,
			role: e.role,
			folder: typeof e.folder === 'string' ? e.folder : '',
			sharedLinked: e.sharedLinked === true,
			hostFile: e.hostFile === true,
			legacyHostFile: e.legacyHostFile === true,
			healthy: e.healthy === true
		})
	}
	return { version: 1, hostTag, updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '', bots }
}

function readManifestFile(file: string, hostTag: HostTag): HostManifest | null {
	try {
		return parseManifest(JSON.parse(fs.readFileSync(file, 'utf8')), hostTag)
	} catch {
		return null
	}
}

/** Read every host's manifest (`hosts/<tag>.json`) from the pulled repo; hosts without one are left out. */
export function readHostManifests(repoDir: string): ManifestSet {
	const set: ManifestSet = {}
	let names: string[] = []
	try {
		names = fs.readdirSync(path.join(repoDir, 'hosts'))
	} catch {
		return set
	}
	for (const name of names.sort()) {
		const tag = name.endsWith('.json') ? name.slice(0, -'.json'.length) : ''
		if (!tag || slugifyHostTag(tag) !== tag) continue
		const m = readManifestFile(manifestPath(repoDir, tag), tag)
		if (m) {
			set[tag] = m
		}
	}
	return set
}

/**
 * Write `hosts/<hostTag>.json` only when its bot list changed (`updatedAt` alone never causes a
 * write). Never writes into a repo that has not been cloned yet.
 */
export function writeHostManifest(options: {
	repoDir: string
	hostTag: HostTag
	bots: ManifestBot[]
	now?: () => number
}): { written: boolean; path: string } {
	const file = manifestPath(options.repoDir, options.hostTag)
	if (!fs.existsSync(path.join(options.repoDir, '.git'))) {
		return { written: false, path: file }
	}
	// A `hosts` folder or manifest that git checked out as a symlink could point anywhere.
	const isSymlink = (p: string): boolean => {
		try {
			return fs.lstatSync(p).isSymbolicLink()
		} catch {
			return false
		}
	}
	for (const p of [path.dirname(file), file]) {
		if (isSymlink(p)) {
			throw new Error(`refusing to write through a symlink: ${p}`)
		}
	}
	const existing = readManifestFile(file, options.hostTag)
	if (existing && JSON.stringify(existing.bots) === JSON.stringify(options.bots)) {
		return { written: false, path: file }
	}
	const manifest: HostManifest = {
		version: 1,
		hostTag: options.hostTag,
		updatedAt: new Date((options.now ?? Date.now)()).toISOString(),
		bots: options.bots
	}
	fs.mkdirSync(path.dirname(file), { recursive: true })
	fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
	return { written: true, path: file }
}

// ---- which device a bot belongs to -----------------------------------------------------------

/**
 * The device a display-name suffix such as `@host-a` points at (case ignored; aliases from the
 * `devices` setting), when that device is known (configured, reported, or this device); else null.
 * Only a hint: the device of a bot is the host whose manifest lists it.
 */
export function deviceHint(botName: string, fleet: FleetOptions, manifests: ManifestSet = {}): HostTag | null {
	const m = /@\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s*$/.exec(botName.trim())
	if (!m) return null
	const suffix = m[1].toLowerCase()
	const devices = fleet.devices ?? NO_DEVICES
	const alias = devices.aliases[suffix]
	if (alias) return alias
	const tag = slugifyHostTag(suffix)
	const known = tag === fleet.hostTag || devices.order.includes(tag) || manifests[tag] !== undefined
	return known ? tag : null
}

function sameName(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * Whether manifest entry `entry` is the bot `bot`. Bot ids are unique (Orca uses UUIDs), so when both
 * carry one only the id counts: two different bots may share a display name on two computers. The
 * name decides only for entries without an id (manifests written by early versions) or a bot without one.
 */
function sameBot(entry: ManifestBot, bot: { id: string | null; botName: string }): boolean {
	if (bot.id !== null && entry.id !== undefined) {
		return entry.id === bot.id
	}
	return sameName(entry.botName, bot.botName)
}

function manifestListsBot(m: HostManifest, bot: { id: string | null; botName: string }): boolean {
	return m.bots.some((b) => sameBot(b, bot))
}

/**
 * Decide which device a bot in this Orca's list runs on:
 * 1. another host's manifest lists its id → that host;
 * 2. another host's manifest lists its display name in an entry without an id (early versions), and the
 *    name's suffix does not point here → that host;
 * 3. the suffix points at a device that has not reported yet → that device (provisional, not mounted here);
 * 4. the suffix points at a device whose manifest has an instance of the same role → that device;
 * 5. otherwise this device.
 */
export function makeOwnership(fleet: FleetOptions, manifests: ManifestSet): (bot: BotIdentity) => Ownership {
	const hostTag = fleet.hostTag
	const others = Object.keys(manifests)
		.filter((t) => t !== hostTag)
		.sort()
	return (bot) => {
		if (bot.id !== null) {
			const byId = others.find((t) => manifests[t]!.bots.some((b) => b.id === bot.id))
			if (byId) return { device: byId, by: 'id' }
		}
		const hint = deviceHint(bot.botName, fleet, manifests)
		if (hint !== hostTag) {
			const byName = others.find((t) =>
				manifests[t]!.bots.some((b) => (bot.id === null || b.id === undefined) && sameName(b.botName, bot.botName))
			)
			if (byName) return { device: byName, by: 'name' }
		}
		if (hint && hint !== hostTag) {
			const m = manifests[hint]
			if (!m) return { device: hint, by: 'suffix' }
			if (bot.role && m.bots.some((b) => b.role === bot.role)) return { device: hint, by: 'suffix' }
		}
		return { device: hostTag, by: 'local' }
	}
}

/** The device a bot runs on (see makeOwnership). */
export function makeOwnerOf(fleet: FleetOptions, manifests: ManifestSet): (bot: BotIdentity) => HostTag {
	const ownership = makeOwnership(fleet, manifests)
	return (bot) => ownership(bot).device
}

/** Bot ids/names this host must never mount or report (the `excludeBots` setting): substring match. */
export function makeIsExcluded(patterns: readonly string[]): (botName: string) => boolean {
	return (botName) => patterns.some((p) => p.length > 0 && botName.includes(p))
}

// ---- this device -------------------------------------------------------------------------

/** This device as named by `<orcaRoot>/.host` (tag and description), falling back to the configured tag. */
export function readThisDevice(orcaRoot: string, configured: HostTag): ThisDevice {
	let text = ''
	try {
		text = fs.readFileSync(path.join(orcaRoot, HOST_FILE), 'utf8')
	} catch {
		// unreadable: fall back to settings
	}
	const fromFile = text ? parseHostTagFromText(text) : null
	if (!fromFile) {
		return { hostTag: configured, label: '', source: 'settings' }
	}
	const desc = /^当前设备：\s*[a-z0-9-]+（(.*)）\s*$/m.exec(text.trimStart())?.[1] ?? ''
	return { hostTag: fromFile, label: desc, source: '.host' }
}

// ---- roster: personas, one row per device -------------------------------------------------

function hostFileWords(hostFile: boolean, legacy: boolean): string[] {
	if (hostFile) {
		return legacy ? ['.host 正常', 'HOST.md 待迁移'] : ['.host 正常']
	}
	return legacy ? ['HOST.md 待迁移'] : ['.host 缺失']
}

function stateRow(
	device: HostTag,
	thisDevice: boolean,
	b: { botName: string; folder: string; sharedLinked: boolean; hostFile: boolean; legacyHostFile: boolean },
	reportedAt: number | null,
	extraWords: string[] = []
): RosterRow {
	const words = [
		...(thisDevice ? ['本机'] : []),
		b.sharedLinked ? '共享已挂载' : '共享缺失',
		...hostFileWords(b.hostFile, b.legacyHostFile),
		...extraWords
	]
	const ok = b.sharedLinked && b.hostFile && !b.legacyHostFile
	return {
		device,
		botName: b.botName,
		thisDevice,
		words,
		tone: ok ? 'ok' : 'warning',
		folder: b.folder || undefined,
		reportedAt
	}
}

/**
 * Group bots by persona/role, one row per device instance. This device's rows come from its live
 * link state; other devices' rows come from their manifests. A bot of another device that appears
 * in this Orca's list but is missing from that device's manifest shows as `尚未上报` (no manifest yet)
 * or `该设备清单未列出`. Every role has a row for each device in deviceOrder: a device with no bot
 * of that role shows `未配置` when it has reported (or is this device), and `尚未上报` otherwise.
 * Configured roles are always listed, in their configured order, then any other role seen.
 */
export function buildRoster(
	options: FleetOptions & {
		roles?: readonly RoleDef[]
		mounts: readonly MountEntry[]
		paired: readonly PairedBot[]
		manifests: ManifestSet
	}
): RoleGroup[] {
	const devices = deviceOrder(options, options.manifests)
	const roleDefs = options.roles ?? []
	const flag = (botName: string, device: HostTag): string[] => {
		const hint = deviceHint(botName, options, options.manifests)
		return hint && hint !== device ? [`名称后缀指向 ${hint}`] : []
	}
	const byRole = new Map<string, RosterRow[]>()
	const add = (role: string, row: RosterRow): void => {
		const rows = byRole.get(role) ?? []
		rows.push(row)
		byRole.set(role, rows)
	}
	for (const m of options.mounts) {
		const state = {
			botName: m.botName,
			folder: m.folder,
			sharedLinked: m.sharedLinked,
			hostFile: m.hostFileOk ?? m.hostMdLinked,
			legacyHostFile: m.legacyHostFile ?? false
		}
		add(m.role, stateRow(options.hostTag, true, state, null, flag(m.botName, options.hostTag)))
	}
	for (const tag of devices) {
		if (tag === options.hostTag) continue
		const manifest = options.manifests[tag]
		if (!manifest) continue
		const at = Date.parse(manifest.updatedAt)
		for (const b of manifest.bots) {
			add(b.role, stateRow(tag, false, b, Number.isNaN(at) ? null : at, flag(b.botName, tag)))
		}
	}
	for (const p of options.paired) {
		const manifest = options.manifests[p.device]
		if (manifest && (manifestListsBot(manifest, p) || manifest.bots.some((b) => b.role === p.role))) {
			continue
		}
		add(p.role, {
			device: p.device,
			botName: p.botName,
			thisDevice: false,
			words: [manifest ? '该设备清单未列出' : '尚未上报'],
			tone: 'pending',
			folder: p.folder,
			reportedAt: null
		})
	}
	const configured = roleDefs.map((r) => r.id)
	const roles = [...configured, ...[...byRole.keys()].filter((r) => !configured.includes(r)).sort()]
	const rank = (d: HostTag): number => {
		const i = devices.indexOf(d)
		return i === -1 ? devices.length : i
	}
	return roles.map((role) => {
		const rows = byRole.get(role) ?? []
		const def = roleDefs.find((r) => r.id === role)
		for (const device of [...new Set([...devices, ...(def?.desiredOn ?? [])])]) {
			if (rows.some((r) => r.device === device)) continue
			const reported = device === options.hostTag || options.manifests[device] !== undefined
			rows.push({
				device,
				botName: '',
				thisDevice: device === options.hostTag,
				words: [...(device === options.hostTag ? ['本机'] : []), device === options.hostTag && def?.desiredOn?.includes(device)
					? '待在本机创建' : reported ? '未配置' : '尚未上报'],
				tone: 'pending',
				reportedAt: null
			})
		}
		return {
			role,
			label: def?.label ?? role,
			...(def?.desiredOn ? { targets: def.desiredOn } : {}),
			rows: rows.sort((a, b) => rank(a.device) - rank(b.device) || a.device.localeCompare(b.device) || a.botName.localeCompare(b.botName))
		}
	})
}
