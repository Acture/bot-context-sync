import * as fs from 'node:fs'
import * as path from 'node:path'
import {
	parseConfig,
	parseExcludeBots,
	parseRoles,
	parseRootLedgers,
	slugifyHostTag,
	type DeviceConfig,
	type PluginConfig,
	type RoleDef
} from './config.ts'
import { parseHostTagFromText, readHostIdentity } from './links.ts'
import type { HostTag, TargetHost } from './protocol.ts'

/** Per-device entry of `fleet.json`, keyed by device tag. */
export type FleetHost = {
	rootLedgers?: string[]
	hostDescription?: string
	/** Untrusted registry value, validated at the shared-clone read boundary. */
	logo?: unknown
	pullOnly?: boolean
	excludeBots?: string[]
}

/** `fleet.json` at the root of the shared repository: configuration shared by every device. */
export type FleetFile = {
	devices: DeviceConfig
	roles: RoleDef[]
	hosts: Record<HostTag, FleetHost>
}

export const FLEET_FILE = 'fleet.json'

function stringList(v: unknown): string[] | undefined {
	if (typeof v === 'string') return v.split(/[,\n，]/).map((s) => s.trim()).filter(Boolean)
	if (Array.isArray(v)) return v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
	return undefined
}

/**
 * Parse `fleet.json`:
 * `{ "devices": { "<tag>": ["<alias>", …] }, "roles": { …same as the roles setting… },
 *    "hosts": { "<tag>": { "rootLedgers": […], "hostDescription": "…", "pullOnly": true, "excludeBots": […] } } }`
 * Every key is optional. `devices` may also be an array of tags. Key order is display order.
 */
export function parseFleet(text: string): { fleet: FleetFile | null; error: string | null } {
	let raw: unknown
	try {
		raw = JSON.parse(text)
	} catch (err) {
		return { fleet: null, error: `${FLEET_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` }
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { fleet: null, error: `${FLEET_FILE} must be a JSON object` }
	}
	const obj = raw as Record<string, unknown>
	const devices: DeviceConfig = { order: [], aliases: {} }
	const addDevice = (tagText: string, aliases: string[]): void => {
		const tag = slugifyHostTag(tagText)
		if (!devices.order.includes(tag)) devices.order.push(tag)
		for (const a of aliases) devices.aliases[a.toLowerCase()] = tag
	}
	if (Array.isArray(obj.devices)) {
		for (const d of obj.devices) if (typeof d === 'string') addDevice(d, [])
	} else if (obj.devices && typeof obj.devices === 'object') {
		for (const [tag, aliases] of Object.entries(obj.devices as Record<string, unknown>)) addDevice(tag, stringList(aliases) ?? [])
	}
	let roles: RoleDef[] = []
	if (obj.roles !== undefined) {
		const parsed = parseRoles(JSON.stringify(obj.roles))
		if (parsed.error) return { fleet: null, error: `${FLEET_FILE}: ${parsed.error}` }
		roles = parsed.roles
	}
	const hosts: Record<HostTag, FleetHost> = Object.create(null)
	if (obj.hosts && typeof obj.hosts === 'object' && !Array.isArray(obj.hosts)) {
		for (const [tag, value] of Object.entries(obj.hosts as Record<string, unknown>)) {
			if (!value || typeof value !== 'object') continue
			const h = value as Record<string, unknown>
			const key = slugifyHostTag(tag)
			const logo = tag === key ? h.logo : hosts[key]?.logo
			hosts[key] = {
				rootLedgers: stringList(h.rootLedgers),
				hostDescription: typeof h.hostDescription === 'string' ? h.hostDescription.trim() : undefined,
				...(logo !== undefined ? { logo } : {}),
				pullOnly: typeof h.pullOnly === 'boolean' ? h.pullOnly : undefined,
				excludeBots: stringList(h.excludeBots)
			}
		}
	}
	return { fleet: { devices, roles, hosts }, error: null }
}

/** Read `<repoDir>/fleet.json`; a missing file is not an error. */
export function readFleetFile(repoDir: string): { fleet: FleetFile | null; error: string | null } {
	let text: string
	try {
		const file = path.join(repoDir, FLEET_FILE)
		if (!fs.lstatSync(file).isFile()) return { fleet: null, error: `${FLEET_FILE} must be a regular file` }
		text = fs.readFileSync(file, 'utf8')
	} catch (err) {
		return { fleet: null, error: (err as { code?: string }).code === 'ENOENT' ? null : `Cannot read ${FLEET_FILE}` }
	}
	return parseFleet(text)
}

/** `url` of `[remote "origin"]` in `<repoDir>/.git/config`, read from the file (no git, no network). */
export function targetHosts(cfg: PluginConfig, fleet: FleetFile | null): TargetHost[] {
	const known = [...new Set([...cfg.devices.order, ...(fleet?.devices.order ?? []), ...Object.keys(fleet?.hosts ?? {}), cfg.hostTag])]
	return known.map((tag) => ({ tag, pullOnly: tag === cfg.hostTag ? cfg.pullOnly : fleet?.hosts[tag]?.pullOnly === true }))
}

export function readCloneOrigin(repoDir: string): string | null {
	let text: string
	try {
		text = fs.readFileSync(path.join(repoDir, '.git', 'config'), 'utf8')
	} catch {
		return null
	}
	let inOrigin = false
	for (const line of text.split(/\r?\n/)) {
		const section = /^\s*\[(.+)\]\s*$/.exec(line)
		if (section) {
			inOrigin = /^remote\s+"origin"$/.test(section[1].trim())
			continue
		}
		const m = inOrigin ? /^\s*url\s*=\s*(.+?)\s*$/.exec(line) : null
		if (m) return m[1]
	}
	return null
}

/** Tag an earlier version recorded in `<orcaRoot>/.host` (or legacy `HOST.md`), if any. */
export function readRecordedHostTag(orcaRoot: string): HostTag | null {
	const identity = readHostIdentity(orcaRoot, true)
	return identity ? parseHostTagFromText(identity.text) : null
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/**
 * The effective configuration: plugin settings first; then adoption of an existing install (the
 * clone's origin when `repoUrl` is empty, the tag recorded in `.host` when `hostTag` is `auto`);
 * then `fleet.json` from the shared repository for everything the settings leave empty.
 */
export function resolveConfig(
	raw: Record<string, unknown>,
	env: { orcaRoot: string; platform: NodeJS.Platform; hostname: string; homeDir: string }
): PluginConfig {
	const cfg = parseConfig(raw, env.platform, env.hostname, env.homeDir)
	const notes: string[] = []
	if (!cfg.repoUrl && fs.existsSync(path.join(cfg.repoDir, '.git'))) {
		const origin = readCloneOrigin(cfg.repoDir)
		if (origin) {
			cfg.repoUrl = origin
			cfg.adopted.push('repoUrl')
		}
	}
	const hostSetting = str(raw.hostTag)
	if (hostSetting === '' || hostSetting.toLowerCase() === 'auto') {
		const recorded = readRecordedHostTag(env.orcaRoot)
		if (recorded) {
			cfg.hostTag = recorded
			cfg.adopted.push('hostTag')
		}
	}
	const { fleet, error } = readFleetFile(cfg.repoDir)
	if (error) notes.push(`${error} (ignored)`)
	if (fleet) {
		if (cfg.devices.order.length === 0 && Object.keys(cfg.devices.aliases).length === 0) cfg.devices = fleet.devices
		if (str(raw.roles) === '') cfg.roles = fleet.roles
		const host = fleet.hosts[cfg.hostTag]
		if (host) {
			if (str(raw.rootLedgers) === '' && host.rootLedgers) cfg.rootLedgers = parseRootLedgers(host.rootLedgers.join(','))
			if (str(raw.hostDescription) === '' && host.hostDescription) cfg.hostDescription = host.hostDescription
			if (str(raw.excludeBots) === '' && host.excludeBots) cfg.excludeBots = parseExcludeBots(host.excludeBots.join(','))
			if (host.pullOnly === true) cfg.pullOnly = true
		}
		cfg.fleetFile = true
	}
	cfg.notes.push(...notes)
	return cfg
}
