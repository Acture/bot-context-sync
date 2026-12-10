/** Pure Slack message selection. Diagnostics are counts and fixed reasons only. */
export type SlackAutomation = { id: string; enabled: boolean; botId: string; prefix: string }
export type SlackSummary = { managed: number; enabled: number; rejected: Record<string, number> }
export const SLACK_REJECTION_REASONS = ['once', 'invalid-record', 'nonlocal-target', 'unverified-local-bot', 'prefix', 'unknown-trigger', 'mixed-schedule-events', 'not-slack-message'] as const
export const emptySlackSummary = (): SlackSummary => ({ managed: 0, enabled: 0, rejected: {} })

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)

/** Single-prefix whitespace stays literal. A comma splits a list; each entry is trimmed. */
export function automationPrefixes(raw: unknown): string[] {
	if (typeof raw !== 'string') return []
	const parts = raw.includes(',') ? raw.split(',').map((part) => part.trim()) : [raw]
	if (parts.length > 32 || parts.some((part) => !part.trim() || part.length > 120 || /[\x00-\x1f\x7f]/.test(part))) return []
	return [...new Set(parts)]
}

/** `bot list` can include paired servers. Only a unique top-level bot with no remote placement is local. */
export function localBotIds(value: unknown): Set<string> {
	const bots = record(value).bots
	if (!Array.isArray(bots)) throw new Error('bot_contract_invalid')
	const counts = new Map<string, number>()
	const local = new Set<string>()
	for (const item of bots) {
		const bot = record(item)
		if (!validId(bot.id)) throw new Error('bot_contract_invalid')
		counts.set(bot.id, (counts.get(bot.id) ?? 0) + 1)
		if (!Object.hasOwn(bot, 'server') && !Object.hasOwn(bot, 'client') && !Object.hasOwn(bot, 'onClient')) local.add(bot.id)
	}
	for (const [id, count] of counts) if (count !== 1) local.delete(id)
	return local
}

/**
 * Local, non-empty tasks whose every trigger is slack.message.
 * Schedules, cron, once, mixed or unknown events, and missing or ambiguous fields are rejected.
 */
export function selectSlackMessages(value: unknown, prefixes: string[], bots: Set<string>): { rows: SlackAutomation[]; rejected: Record<string, number> } {
	const { automations, items } = record(value)
	if (!Array.isArray(automations) || !Array.isArray(items)) throw new Error('automation_contract_invalid')
	const rows: SlackAutomation[] = []
	const rejected: Record<string, number> = {}
	const reject = (reason: string): void => { rejected[reason] = (rejected[reason] ?? 0) + 1 }
	const idCounts = new Map<unknown, number>()
	for (const candidate of automations) idCounts.set(record(candidate).id, (idCounts.get(record(candidate).id) ?? 0) + 1)
	for (const candidate of automations) {
		const automation = record(candidate)
		if (automation.once != null) { reject('once'); continue }
		if (!validId(automation.id) || typeof automation.enabled !== 'boolean' || idCounts.get(automation.id) !== 1) { reject('invalid-record'); continue }
		const selectors = items.map(record).filter((item) => item.automationId === automation.id)
		if (selectors.length !== 1 || record(selectors[0].selector).kind !== 'self' || automation.executionTargetType !== 'local' || automation.executionTargetId !== 'local' || automation.schedulerOwner !== 'local_host_service') {
			reject('nonlocal-target'); continue
		}
		const botId = record(automation.bot).botId
		if (!validId(botId) || !bots.has(botId)) { reject('unverified-local-bot'); continue }
		const prefix = prefixes.find((item) => item.trim() && typeof automation.name === 'string' && automation.name.startsWith(item))
		if (!prefix) { reject('prefix'); continue }
		const schedulePresent = (typeof automation.rrule === 'string' && automation.rrule.trim().length > 0) ||
			(typeof automation.dtstart === 'number' && Number.isFinite(automation.dtstart)) ||
			(typeof automation.cron === 'string' ? automation.cron.trim().length > 0 : automation.cron != null)
		const scheduleAmbiguous = !schedulePresent && (automation.rrule !== null || automation.dtstart !== null || automation.cron != null)
		const triggers = Array.isArray(automation.on) ? automation.on : null
		if (scheduleAmbiguous) { reject('unknown-trigger'); continue }
		if (schedulePresent && triggers !== null && triggers.length > 0) { reject('mixed-schedule-events'); continue }
		if (schedulePresent || triggers === null || triggers.length === 0) { reject('unknown-trigger'); continue }
		const parsed = triggers.map(record)
		if (parsed.some((trigger) => typeof trigger.source !== 'string' || typeof trigger.event !== 'string')) { reject('unknown-trigger'); continue }
		if (!parsed.every((trigger) => trigger.source === 'slack' && trigger.event === 'message')) { reject('not-slack-message'); continue }
		rows.push({ id: automation.id, enabled: automation.enabled, botId, prefix })
	}
	return { rows, rejected }
}
