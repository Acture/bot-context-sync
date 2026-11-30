import {
	atom,
	Badge,
	Button,
	Card,
	Code,
	EmptyState,
	Heading,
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
	type PanelContext
} from 'orca'
import type { RoleGroup, RosterRow, SyncOutcome, SyncSnapshot } from './protocol.ts'

const snapshot = atom<SyncSnapshot | null>('snapshot', null)
const busy = atom('busy', false)
const actionError = atom<string | null>('actionError', null)
const showFolders = atom('showFolders', false)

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

			<Row gap="xs">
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
					</Card>
				))
			)}
		</Stack>
	)
}
