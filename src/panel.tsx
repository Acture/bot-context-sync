import {
	atom,
	Badge,
	Button,
	Card,
	Checkbox,
	Code,
	EmptyState,
	Heading,
	Input,
	List,
	ListItem,
	plugin,
	read,
	RelativeTime,
	Row,
	set,
	Stack,
	Switch,
	Text,
	Textarea,
	type PanelContext
} from 'orca'
import type { CardResult, DeclarationResult, RoleGroup, RosterRow, SyncOutcome, SyncSnapshot, TargetHost } from './protocol.ts'

const snapshot = atom<SyncSnapshot | null>('snapshot', null)
const busy = atom('busy', false)
const actionError = atom<string | null>('actionError', null)
const showFolders = atom('showFolders', false)
const addOpen = atom('addRole.open', false)
const addResult = atom<DeclarationResult | null>('addRole.result', null)
const cardResults = atom<{ roleId: string; results: CardResult[] } | null>('creationCards.results', null)
const fields = [
	{ key: 'roleId', label: 'Role ID', maxLength: 64 },
	{ key: 'label', label: 'Label', maxLength: 120 },
	{ key: 'keywords', label: 'Keywords (comma-separated)', maxLength: 800 },
	{ key: 'purpose', label: 'Purpose (one line)', maxLength: 240 },
	{ key: 'watches', label: 'Watches (optional)', maxLength: 400 },
	{ key: 'does', label: 'Does (optional)', maxLength: 400 },
	{ key: 'reports', label: 'Reports (optional)', maxLength: 400 }
] as const
const emptyRole = { roleId: '', label: '', keywords: '', purpose: '', watches: '', does: '', reports: '' }
const draft = atom('addRole.draft', emptyRole)
const targets = atom<string[]>('addRole.targets', [])
const agents = atom<Record<string, string>>('addRole.agents', {})

function showAddRole(hosts: TargetHost[]): void {
	set(draft, emptyRole)
	set(agents, {})
	set(targets, hosts.filter((h) => !h.pullOnly).map((h) => h.tag))
	set(addResult, null)
	set(addOpen, true)
}

async function submitRole(): Promise<void> {
	const { roleId, label, keywords, purpose, watches, does, reports } = read(draft)
	const desiredOn = read(targets)
	const defaultAgentByHost = Object.fromEntries(Object.entries(read(agents)).filter(([tag, agent]) => desiredOn.includes(tag) && agent.trim()).map(([tag, agent]) => [tag, agent.trim()]))
	set(busy, true)
	set(actionError, null)
	try {
		const result = await plugin.request('sync.addRole', {
			roleId: roleId.trim(), label, keywords: keywords.split(/[,，]/).map((k) => k.trim()).filter(Boolean), purpose, desiredOn,
			...(watches.trim() ? { watches } : {}), ...(does.trim() ? { does } : {}), ...(reports.trim() ? { reports } : {}),
			...(Object.keys(defaultAgentByHost).length ? { defaultAgentByHost } : {})
		}, { timeoutMs: 120_000 })
		set(addResult, result)
	} catch (err) {
		set(actionError, err instanceof Error ? err.message : String(err))
	} finally { set(busy, false) }
}

async function requestCards(roleId: string, localOnly: boolean): Promise<void> {
	set(busy, true)
	set(actionError, null)
	set(cardResults, null)
	try {
		const results = await plugin.request('sync.creationCards', { roleId, localOnly }, { timeoutMs: 60_000 })
		set(cardResults, { roleId, results })
	} catch (err) {
		set(actionError, err instanceof Error ? err.message : String(err))
	} finally { set(busy, false) }
}

function AddRole({ hosts, disabled }: { hosts: TargetHost[]; disabled: boolean }) {
	const form = read(draft)
	const chosen = read(targets)
	const byHost = read(agents)
	const result = read(addResult)
	const synced = result?.status === 'synced'
	return (
		<Card title="Add Role" description="Declare shared context and target devices. This does not create bots or send offers.">
			<Stack gap="sm">
				{fields.map(({ key, label, maxLength }) => (
					<Input key={key} label={label} maxLength={maxLength} disabled={disabled || synced} value={form[key]} onChange={(value) => set(draft, { ...read(draft), [key]: value })} />
				))}
				<Text weight="semibold">Desired devices</Text>
				{hosts.map(({ tag, pullOnly }) => (
					<Stack key={tag} gap="xs">
						<Checkbox label={pullOnly ? `${tag} (pull-only)` : tag} checked={chosen.includes(tag)} disabled={disabled || synced}
							onChange={(checked) => set(targets, checked ? [...read(targets), tag] : read(targets).filter((t) => t !== tag))} />
						{chosen.includes(tag) ? <Input label={`${tag} default agent (optional)`} maxLength={64} value={byHost[tag] ?? ''} disabled={disabled || synced}
							onChange={(value) => set(agents, { ...read(agents), [tag]: value })} /> : null}
					</Stack>
				))}
				{result ? <Text tone={synced ? 'success' : result.status === 'local' ? 'warning' : 'danger'}>{result.message}</Text> : null}
				<Row gap="xs" wrap>
					{!synced ? <Button disabled={disabled} onPress={submitRole}>{result?.status === 'local' ? 'Retry unchanged declaration' : 'Declare & Sync'}</Button> : null}
					{synced && chosen.length ? <Button disabled={disabled} onPress={() => requestCards(form.roleId.trim(), false)}>Send to missing targets</Button> : null}
					<Button variant="outline" disabled={disabled} onPress={() => set(addOpen, false)}>{synced ? 'Close' : 'Cancel'}</Button>
				</Row>
			</Stack>
		</Card>
	)
}

/** Roles from an older worker that sends no `roles` field: this device's mounts only. */
function fallbackRoles(state: SyncSnapshot): RoleGroup[] {
	const groups = new Map<string, RosterRow[]>()
	for (const m of state.mounts) {
		const rows = groups.get(m.role) ?? []
		rows.push({
			device: state.hostTag,
			botName: m.botName,
			thisDevice: true,
			words: ['本机', m.sharedLinked ? '共享已挂载' : '共享缺失', m.hostMdLinked ? '.host 正常' : '.host 缺失'],
			tone: m.healthy ? 'ok' : 'warning',
			folder: m.folder
		})
		groups.set(m.role, rows)
	}
	return [...groups.entries()].map(([role, rows]) => ({ role, label: role, rows }))
}

function rowIcon(row: RosterRow): 'check' | 'warning' | 'info' {
	return row.tone === 'ok' ? 'check' : row.tone === 'warning' ? 'warning' : 'info'
}

function rowDescription(row: RosterRow, withFolder: boolean): string {
	const words = withFolder && row.folder ? [...row.words, `文件夹 ${row.folder}`] : row.words
	return words.join(' · ')
}

function toneForOutcome(outcome: SyncOutcome): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
	switch (outcome) {
		case 'synced':
		case 'pushed':
		case 'pulled':
			return 'success'
		case 'offline':
		case 'conflict_recovered':
			return 'warning'
		case 'blocked':
		case 'error':
			return 'danger'
		default:
			return 'neutral'
	}
}

async function handleSyncNow(): Promise<void> {
	set(busy, true)
	set(actionError, null)
	try {
		const next = await plugin.request('sync.now')
		set(snapshot, next)
	} catch (err) {
		set(actionError, err instanceof Error ? err.message : String(err))
	} finally {
		set(busy, false)
	}
}

async function handleMountLinks(): Promise<void> {
	set(busy, true)
	set(actionError, null)
	try {
		await plugin.request('sync.mountLinks')
		const next = await plugin.request('sync.status')
		set(snapshot, next)
	} catch (err) {
		set(actionError, err instanceof Error ? err.message : String(err))
	} finally {
		set(busy, false)
	}
}

async function handlePruneLinks(): Promise<void> {
	set(busy, true)
	set(actionError, null)
	try {
		await plugin.request('sync.pruneLinks')
		const next = await plugin.request('sync.status')
		set(snapshot, next)
	} catch (err) {
		set(actionError, err instanceof Error ? err.message : String(err))
	} finally {
		set(busy, false)
	}
}

export function setup(ctx: PanelContext): void {
	ctx.subscriptions.push(
		plugin.on('sync.stateChanged', (next) => {
			set(snapshot, next)
		})
	)
	void plugin
		.request('sync.status')
		.then((next) => set(snapshot, next))
		.catch((err) => set(actionError, err instanceof Error ? err.message : String(err)))
}

export default function Panel() {
	const state = read(snapshot)
	const isBusy = read(busy)
	const errText = read(actionError)
	const withFolders = read(showFolders)
	const showingAdd = read(addOpen)
	const deliveries = read(cardResults)

	if (!state) {
		return (
			<Stack gap="md">
				<Heading level={2}>Bot Context Sync</Heading>
				<Text muted>Loading sync status...</Text>
				{errText ? <Text tone="danger">{errText}</Text> : null}
			</Stack>
		)
	}

	const device = state.thisDevice ?? { hostTag: state.hostTag, label: '', source: 'settings' as const }
	const roles = state.roles ?? fallbackRoles(state)

	return (
		<Stack gap="md">
			<Row justify="between" align="center">
				<Heading level={2}>Bot Context Sync</Heading>
				<Row gap="xs">
					<Badge tone="accent">{device.hostTag}</Badge>
					{state.pullOnly ? <Badge tone="warning">Pull-only</Badge> : null}
					<Badge tone={toneForOutcome(state.outcome)}>{state.running ? 'syncing' : state.outcome}</Badge>
				</Row>
			</Row>

			<Text size="sm">
				{device.label ? `This device: ${device.hostTag}（${device.label}）` : `This device: ${device.hostTag}`}
				{device.source === 'settings' ? ' — .host not readable, using settings' : ''}
			</Text>

			<Row gap="xs" wrap>
				{state.addRoleHosts?.length && !showingAdd ? <Button icon="add" disabled={isBusy || state.running} onPress={() => showAddRole(state.addRoleHosts!)}>Add Role</Button> : null}
				<Button disabled={isBusy || state.running} onPress={handleSyncNow}>
					Sync Now
				</Button>
				<Button variant="outline" disabled={isBusy} onPress={handleMountLinks}>
					Repair Links
				</Button>
				<Button variant="outline" disabled={isBusy} onPress={handlePruneLinks}>
					Remove Stale Links
				</Button>
			</Row>

			{errText ? <Text tone="danger">{errText}</Text> : null}
			{showingAdd && state.addRoleHosts?.length ? <AddRole hosts={state.addRoleHosts} disabled={isBusy || state.running} /> : null}
			{state.failover?.enabled ? <Card title={`Failover: ${state.failover.role}`} description={`Desired: ${state.failover.desiredRole} · Active leader: ${state.failover.activeLeader ?? 'unconfirmed'} · Automations: ${state.failover.automationStatus} · Failed cycles: ${state.failover.consecutiveFailures}`}>
				<Stack gap="xs">
					{state.failover.slack ? <Text size="xs">{`Slack messages: ${state.failover.slack.managed} managed (${state.failover.slack.enabled} enabled)`}</Text> : null}
					{Object.entries(state.failover.slack?.rejected ?? {}).map(([reason, count]) => <Text key={reason} size="xs" tone="neutral">{`Excluded (${reason}): ${count}`}</Text>)}
					{state.failover.peers.map((peer) => <Text key={peer.hostTag} size="xs">{`${peer.hostTag}: direct ${peer.direct} · heartbeat ${peer.heartbeat}`}</Text>)}
					{state.failover.errors.map((error) => <Text key={error} tone="warning" size="xs">{error}</Text>)}
				</Stack>
			</Card> : state.failover?.automationStatus === 'error' ? <Text tone="warning">Controlled automation cleanup failed; check local Orca CLI.</Text> : null}
			{deliveries ? <Card title={`Creation handoffs: ${deliveries.roleId}`} description="Delivered means the handoff reached a secretary, not that a bot exists.">
				<List label="Dispatch results">
					{deliveries.results.map((r) => <ListItem key={r.host} title={`${r.host} · ${r.status}`} description={r.message} />)}
				</List>
			</Card> : null}

			<Card title="Repository Status" description={state.message}>
				<Stack gap="xs">
					<Row justify="between">
						<Text muted size="xs">
							Last sync
						</Text>
						<Text size="xs">
							{state.lastSyncAt ? <RelativeTime at={state.lastSyncAt} /> : 'never'}
						</Text>
					</Row>
					<Row justify="between">
						<Text muted size="xs">
							Commit
						</Text>
						<Code>{state.commitSha ?? 'none'}</Code>
					</Row>
					<Row justify="between">
						<Text muted size="xs">
							Folder
						</Text>
						<Code>{state.repoDir}</Code>
					</Row>
				</Stack>
			</Card>

			{state.conflicts.length > 0 ? (
				<Card
					title={`Rebase Conflicts (${state.conflicts.length})`}
					description="Saved separately so sync never stalls. Review and remove after merging."
				>
					<List label="Conflict files">
						{state.conflicts.map((file) => (
							<ListItem key={file} title={file} icon="warning" />
						))}
					</List>
				</Card>
			) : null}

			{(state.syncWarnings ?? []).length > 0 ? (
				<Card title="Sync Warnings" description="Syncing continued; these need a look.">
					<Stack gap="xs">
						{(state.syncWarnings ?? []).map((msg) => (
							<Text key={msg} tone="warning" size="xs">
								{msg}
							</Text>
						))}
					</Stack>
				</Card>
			) : null}

			{state.mountErrors.length > 0 ? (
				<Card title="Mount Warnings">
					<Stack gap="xs">
						{state.mountErrors.map((msg) => (
							<Text key={msg} tone="danger" size="xs">
								{msg}
							</Text>
						))}
					</Stack>
				</Card>
			) : null}

			<Row justify="between" align="center">
				<Heading level={3}>{`Bots by Role (${roles.length})`}</Heading>
				<Switch
					label="Show folders"
					checked={withFolders}
					onChange={(checked) => set(showFolders, checked)}
				/>
			</Row>
			{roles.length === 0 ? (
				<EmptyState
					title="No matching bots found"
					description="Bots whose names match a role appear here, grouped by role, one row per device."
					icon="bot"
				/>
			) : (
				roles.map((group) => (
					<Card key={group.role} title={`${group.role} ${group.label}`}>
						<List label={`${group.role} ${group.label}`}>
							{group.rows.map((row) => (
								<ListItem
									key={`${row.device}:${row.botName}:${row.folder ?? ''}`}
									title={row.botName ? `${row.device} · ${row.botName}` : row.device}
									description={rowDescription(row, withFolders)}
									icon={rowIcon(row)}
									current={row.thisDevice}
								/>
							))}
						</List>
						{group.targets?.length ? <Stack gap="xs">
							<Row gap="xs" wrap>
								{group.offerCommand ? <Button variant="outline" disabled={isBusy || state.running} onPress={() => requestCards(group.role, true)}>Ask local secretary</Button> : null}
								<Button variant="outline" disabled={isBusy || state.running} onPress={() => requestCards(group.role, false)}>Send to missing targets</Button>
							</Row>
							{group.offerCommand ? <Textarea label="Copy this command into your local secretary chat" value={group.offerCommand} rows={2} /> : null}
						</Stack> : null}
					</Card>
				))
			)}
		</Stack>
	)
}
