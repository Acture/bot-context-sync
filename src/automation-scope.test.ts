import { assert, test } from 'orca/testing'
import { automationPrefixes, localBotIds, selectSlackMessages } from './automation-scope.ts'
import { parseFailoverConfig } from './failover.ts'

const bots = { bots: [{ id: 'bot-local' }, { id: 'bot-remote', server: { name: 'Peer' } }, { id: 'bot-client', client: { name: 'other' } }] }
const task = (id: string, extra: Record<string, unknown> = {}) => ({
	id, name: `Slack｜${id}`, enabled: false, bot: { botId: 'bot-local' },
	executionTargetType: 'local', executionTargetId: 'local', schedulerOwner: 'local_host_service',
	rrule: null, dtstart: null, cron: null, once: null,
	on: [{ source: 'slack', event: 'message' }], ...extra
})
const roster = (rows: Record<string, unknown>[]) => ({ automations: rows, items: rows.map((row) => ({ automationId: row.id, selector: { kind: 'self' } })) })
const ids = (rows: Record<string, unknown>[], prefixes = ['Slack｜']) => selectSlackMessages(roster(rows), prefixes, localBotIds(bots)).rows.map((row) => row.id)

test('prefix lists keep a single legacy value literal and reject empty or unsafe entries', () => {
	assert.deepEqual(automationPrefixes(' Slack｜'), [' Slack｜'])
	assert.deepEqual(automationPrefixes('Slack｜, Shared｜,Slack｜'), ['Slack｜', 'Shared｜'])
	for (const value of ['', ' ', ',', 'Slack｜,', 'a,,b', 'a\nb', 'x'.repeat(121), Array(33).fill('a').join(','), 7, null]) assert.deepEqual(automationPrefixes(value), [])
	assert.ok(parseFailoverConfig({ priorityOrder: 'desktop', failoverAutomationPrefix: ' ' }).failoverErrors.some((error) => error.startsWith('failoverAutomationPrefix')))
	assert.equal(parseFailoverConfig({ priorityOrder: 'desktop' }).failoverAutomationPrefix, 'Slack｜')
})

test('local bot identity ignores remote placement and duplicate ids', () => {
	assert.deepEqual([...localBotIds(bots)], ['bot-local'])
	assert.deepEqual([...localBotIds({ bots: [{ id: 'same' }, { id: 'same', server: {} }] })], [])
	assert.throws(() => localBotIds({}), /bot_contract_invalid/)
	assert.throws(() => selectSlackMessages({ automations: [] }, ['Slack｜'], new Set(['bot-local'])), /automation_contract_invalid/)
})

test('only a non-empty all-slack.message local task is selected', () => {
	const rows = [
		task('inbox'),
		task('two', { on: [{ source: 'slack', event: 'message' }, { source: 'slack', event: 'message' }] }),
		task('mention', { on: [{ source: 'slack', event: 'mentioned' }] }),
		task('reaction', { on: [{ source: 'slack', event: 'reaction' }] }),
		task('github', { on: [{ source: 'github', event: 'comment' }] }),
		task('mixed', { on: [{ source: 'slack', event: 'message' }, { source: 'linear', event: 'assigned' }] }),
		task('daily', { rrule: 'FREQ=DAILY', dtstart: 1_700_000_000_000, on: undefined }),
		task('cron', { cron: '0 9 * * *' }),
		task('once', { once: { by: 1 } }),
		task('missing-rrule', { rrule: undefined }),
		task('missing-dtstart', { dtstart: undefined }),
		task('empty-on', { on: [] }),
		task('missing-on', { on: undefined }),
		task('bad-trigger', { on: [{ source: 'slack' }] }),
		task('remote-bot', { bot: { botId: 'bot-remote' } }),
		task('client-bot', { bot: { botId: 'bot-client' } }),
		task('other-name', { name: 'Other｜inbox' }),
		task('remote-target', { executionTargetType: 'ssh' }),
		task('dup'), task('dup')
	]
	const selected = selectSlackMessages(roster(rows), automationPrefixes('Slack｜, Shared｜'), localBotIds(bots))
	assert.deepEqual(selected.rows.map((row) => row.id), ['inbox', 'two'])
	assert.equal(selected.rejected.once, 1)
	assert.equal(selected.rejected['not-slack-message'], 4)
	assert.equal(selected.rejected['unknown-trigger'], 6)
	assert.equal(selected.rejected['mixed-schedule-events'], 1)
	assert.equal(selected.rejected['unverified-local-bot'], 2)
	assert.equal(selected.rejected.prefix, 1)
	assert.equal(selected.rejected['nonlocal-target'], 1)
	assert.equal(selected.rejected['invalid-record'], 2)
	assert.deepEqual(ids([task('shared', { name: 'Shared｜desk' })], ['Slack｜', 'Shared｜']), ['shared'])
	const ambiguous = roster([task('inbox')])
	ambiguous.items.push({ automationId: 'inbox', selector: { kind: 'self' } })
	assert.deepEqual(selectSlackMessages(ambiguous, ['Slack｜'], localBotIds(bots)).rows, [])
})
