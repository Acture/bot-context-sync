import {
	atom,
	Badge,
	Button,
	Card,
	Checkbox,
	Code,
	Collapsible,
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
import type {
	CardResult,
	DeclarationResult,
	DeployInfo,
	DeployResult,
	RoleGroup,
	RosterRow,
	SyncOutcome,
	SyncSnapshot,
	TargetHost
} from './protocol.ts'

const snapshot = atom<SyncSnapshot | null>('snapshot', null)
const busy = atom('busy', false)
const actionError = atom<string | null>('actionError', null)
const showFolders = atom('showFolders', false)
const addOpen = atom('addRole.open', false)
const addResult = atom<DeclarationResult | null>('addRole.result', null)
const cardResults = atom<{ roleId: string; results: CardResult[] } | null>('creationCards.results', null)
/** The last Deploy, Resend or Cancel answer per role. */
const deployOutcomes = atom<Record<string, DeployResult>>('deploy.outcomes', {})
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

/** Handoffs to the other targeted devices; this device uses Deploy. */
async function requestCards(roleId: string): Promise<void> {
	set(busy, true)
	set(actionError, null)
	set(cardResults, null)
	try {
		const results = await plugin.request('sync.creationCards', { roleId, localOnly: false }, { timeoutMs: 60_000 })
		set(cardResults, { roleId, results })
	} catch (err) {
		set(actionError, err instanceof Error ? err.message : String(err))
	} finally { set(busy, false) }
}

async function deployAction(roleId: string, run: () => Promise<DeployResult>): Promise<void> {
	set(busy, true)
	set(actionError, null)
	try {
		const result = await run()
		set(deployOutcomes, { ...read(deployOutcomes), [roleId]: result })
	} catch (err) {
		set(deployOutcomes, { ...read(deployOutcomes), [roleId]: { status: 'error', message: err instanceof Error ? err.message : String(err) } })
	} finally { set(busy, false) }
}

const requestDeploy = (roleId: string, resend: boolean): Promise<void> =>
	deployAction(roleId, () => plugin.request('sync.deployRole', resend ? { roleId, resend } : { roleId }, { timeoutMs: 90_000 }))

const cancelDeploy = (roleId: string): Promise<void> =>
	deployAction(roleId, () => plugin.request('sync.cancelDeploy', { roleId }))

function deployTone(state: DeployInfo['state']): 'neutral' | 'success' | 'warning' | 'danger' {
	return state === 'refused' ? 'danger' : state === 'offered' ? 'success' : state === 'pending' ? 'warning' : 'neutral'
}

function outcomeTone(status: DeployResult['status']): 'success' | 'warning' | 'danger' {
	return status === 'error' ? 'danger' : status === 'manual' || status === 'pending' ? 'warning' : 'success'
}

/**
 * The last answer to a Deploy, Resend or Cancel press, while it still says something about the current
 * state: why a waiting proposal was not handed over, a repeated press, a withdrawal, or an error.
 * Ongoing instructions come from the proposal itself (`deploy.message`).
 */
function currentOutcome(outcome: DeployResult | undefined, deploy: DeployInfo): DeployResult | undefined {
	switch (outcome?.status) {
		case 'error':
			return outcome
		case 'manual':
			return deploy.state === 'pending' && deploy.via === 'manual' ? outcome : undefined
		case 'pending':
			return deploy.state === 'pending' || deploy.state === 'offered' ? outcome : undefined
		case 'cancelled':
			return deploy.state === 'available' ? outcome : undefined
		default:
			return undefined
	}
}

/** Deploy for a role with no bot on this device: propose it, then follow the proposal until the bot exists. */
function DeployControls({ roleId, deploy, disabled }: { roleId: string; deploy: DeployInfo; disabled: boolean }) {
	const outcome = currentOutcome(read(deployOutcomes)[roleId], deploy)
	const waiting = deploy.state === 'pending' || deploy.state === 'offered' || deploy.state === 'refused'
	return (
		<Stack gap="xs">
			{deploy.state === 'available' ? (
				<Text size="xs" muted>{`Proposes ${deploy.name} on an Orca card; nothing is created until you press Create bot.`}</Text>
			) : null}
			{deploy.message ? <Text size="xs" muted={deploy.state === 'unavailable'} tone={deployTone(deploy.state)}>{deploy.message}</Text> : null}
			{waiting && deploy.since ? (
				<Text size="xs" muted>
					{`${deploy.name} proposed `}
					<RelativeTime at={deploy.since} />
				</Text>
			) : null}
			{outcome ? <Text size="xs" tone={outcomeTone(outcome.status)}>{outcome.message}</Text> : null}
			{deploy.state === 'available' || waiting ? (
				<Row gap="xs" wrap>
					{deploy.state === 'available' ? <Button icon="rocket" disabled={disabled} onPress={() => requestDeploy(roleId, false)}>Deploy to this device</Button> : null}
					{waiting ? <Button variant="outline" icon="refresh" disabled={disabled} onPress={() => requestDeploy(roleId, true)}>{deploy.state === 'refused' ? 'Try again' : 'Resend offer'}</Button> : null}
					{waiting ? <Button variant="ghost" disabled={disabled} onPress={() => cancelDeploy(roleId)}>Cancel</Button> : null}
				</Row>
			) : null}
			{deploy.command ? (
				// Keyed by route, so a proposal waiting for the owner to run it opens even if a handed-over one was shown.
				<Collapsible key={deploy.via ?? 'none'} title="Command" description="Run it from a bot's chat on this device" defaultOpen={deploy.via === 'manual'}>
					<Textarea label="Run this from a bot's chat on this device" value={deploy.command} rows={2} />
				</Collapsible>
			) : null}
		</Stack>
	)
}

function AddRole({ hosts, hostTag, disabled }: { hosts: TargetHost[]; hostTag: string; disabled: boolean }) {
	const form = read(draft)
	const chosen = read(targets)
	const byHost = read(agents)
	const result = read(addResult)
	const synced = result?.status === 'synced'
	return (
		<Card title="Add Role" description="Declare shared context and target devices. This does not create bots or send offers; Deploy on the role card proposes this device's bot.">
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
					{synced && chosen.some((tag) => tag !== hostTag) ? <Button disabled={disabled} onPress={() => requestCards(form.roleId.trim())}>Send to missing targets</Button> : null}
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
			folder: m.folder,
			avatar: m.avatar
		})
		groups.set(m.role, rows)
	}
	return [...groups.entries()].map(([role, rows]) => ({ role, label: role, rows }))
}

function rowIcon(row: RosterRow): 'check' | 'warning' | 'info' {
	return row.tone === 'ok' ? 'check' : row.tone === 'warning' ? 'warning' : 'info'
}

const avatarLabels = {
	generated: '头像已生成',
	skipped: '头像已跳过',
	invalid: '头像无效或无法生成',
	existing: '保留现有头像',
	'not-generated': '头像未生成'
}

function rowDescription(row: RosterRow, withFolder: boolean): string {
	return [
		...row.words,
		...(row.avatar ? [avatarLabels[row.avatar.status]] : []),
		...(withFolder && row.folder ? [`文件夹 ${row.folder}`] : []),
		...(withFolder && row.avatar ? [row.avatar.path] : [])
	].join(' · ')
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
			{showingAdd && state.addRoleHosts?.length ? <AddRole hosts={state.addRoleHosts} hostTag={device.hostTag} disabled={isBusy || state.running} /> : null}
			{state.failover?.enabled ? <Card title={`Failover: ${state.failover.role}`} description={`Desired: ${state.failover.desiredRole} · Active leader: ${state.failover.activeLeader ?? 'unconfirmed'} · Automations: ${state.failover.automationStatus} · Failed cycles: ${state.failover.consecutiveFailures}`}>
				<Stack gap="xs">
					{state.failover.slack ? <Text size="xs">{`Slack messages: ${state.failover.slack.managed} managed (${state.failover.slack.enabled} enabled)`}</Text> : null}
					{Object.entries(state.failover.slack?.rejected ?? {}).map(([reason, count]) => <Text key={reason} size="xs" tone="neutral">{`Excluded (${reason}): ${count}`}</Text>)}
					{state.failover.peers.map((peer) => <Text key={peer.hostTag} size="xs">{`${peer.hostTag}: direct ${peer.direct} · heartbeat ${peer.heartbeat}`}</Text>)}
					{state.failover.errors.map((error) => <Text key={error} tone="warning" size="xs">{error}</Text>)}
				</Stack>
			</Card> : state.failover?.automationStatus === 'error' ? <Text tone="warning">Controlled automation cleanup failed; check local Orca CLI.</Text> : null}
			{deliveries ? <Card title={`Creation handoffs: ${deliveries.roleId}`} description="Delivered means the handoff reached a secretary, not that a bot exists. This device uses Deploy on the role card.">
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
					<Collapsible title="Local folder">
						<Code>{state.repoDir}</Code>
					</Collapsible>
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
						{group.deploy ? <DeployControls roleId={group.role} deploy={group.deploy} disabled={isBusy || state.running} /> : null}
						{group.targets?.some((tag) => tag !== device.hostTag) ? (
							<Row gap="xs" wrap>
								<Button variant="outline" disabled={isBusy || state.running} onPress={() => requestCards(group.role)}>Send to missing targets</Button>
							</Row>
						) : null}
					</Card>
				))
			)}
		</Stack>
	)
}
