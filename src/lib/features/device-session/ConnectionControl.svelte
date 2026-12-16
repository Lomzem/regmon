<script lang="ts">
	import Pause from '@lucide/svelte/icons/pause';
	import Play from '@lucide/svelte/icons/play';
	import Plus from '@lucide/svelte/icons/plus';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import { Badge } from '$lib/components/ui/badge';
	import { buttonVariants } from '$lib/components/ui/button';
	import { ButtonGroup } from '$lib/components/ui/button-group';
	import { cn } from '$lib/utils';
	import { normalizeBridgeWsUrl } from './bridge-command';
	import type { DeviceSession } from './session.svelte';
	import { formatLiveAge, formatSessionErrorLabel, isStaleAge } from './status-labels';
	import { POLL_INTERVALS, type PollIntervalMs } from './types';

	let { session }: { session: DeviceSession } = $props();

	let nowMs = $state(Date.now());

	$effect(() => {
		if (session.status.kind !== 'live') return;
		nowMs = Date.now();
		const timer = setInterval(() => {
			nowMs = Date.now();
		}, 1000);
		return () => clearInterval(timer);
	});

	let transportLocked = $derived(session.connected || session.status.kind === 'connecting');
	let wsUrlValid = $derived(normalizeBridgeWsUrl(session.bridgeWsUrl) !== null);
	let canConnect = $derived(session.mode === 'bridge' ? wsUrlValid : session.serialSupported);

	let statusView = $derived.by(() => {
		const current = session.status;
		if (current.kind === 'idle') {
			return { label: 'Idle', variant: 'secondary' as const };
		}
		if (current.kind === 'connecting') {
			return { label: 'Connecting', variant: 'secondary' as const };
		}
		if (current.kind === 'waiting') {
			return { label: 'Waiting', variant: 'secondary' as const };
		}
		if (current.kind === 'error') {
			return { label: formatSessionErrorLabel(current.error), variant: 'destructive' as const };
		}
		if (session.paused) {
			return { label: 'Paused', variant: 'outline' as const };
		}
		const ageMs =
			session.frame.capturedAt !== null ? Math.max(0, nowMs - session.frame.capturedAt) : 0;
		if (isStaleAge(ageMs, session.intervalMs)) {
			return { label: `Stale ${formatLiveAge(ageMs)}`, variant: 'warning' as const };
		}
		return { label: `Live ${formatLiveAge(ageMs)}`, variant: 'default' as const };
	});

	function handlePortChange(event: Event): void {
		const target = event.currentTarget as HTMLSelectElement;
		session.selectPort(Number(target.value));
	}

	function handleIntervalChange(event: Event): void {
		const target = event.currentTarget as HTMLSelectElement;
		const parsed = Number(target.value);
		if (parsed === 100 || parsed === 250 || parsed === 1000) {
			session.setIntervalMs(parsed as PollIntervalMs);
		}
	}
</script>

<div class="flex min-w-0 flex-wrap items-center gap-2" data-testid="connection-control">
	<ButtonGroup aria-label="Transport">
		<button
			type="button"
			data-slot="button"
			class={cn(
				buttonVariants({ variant: session.mode === 'serial' ? 'secondary' : 'outline', size: 'sm' })
			)}
			aria-pressed={session.mode === 'serial'}
			disabled={transportLocked}
			onclick={() => session.setMode('serial')}
		>
			Serial
		</button>
		<button
			type="button"
			data-slot="button"
			class={cn(
				buttonVariants({ variant: session.mode === 'bridge' ? 'secondary' : 'outline', size: 'sm' })
			)}
			aria-pressed={session.mode === 'bridge'}
			disabled={transportLocked}
			onclick={() => session.setMode('bridge')}
		>
			Bridge
		</button>
	</ButtonGroup>

	{#if session.mode === 'serial'}
		<select
			class="h-8 max-w-44 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
			aria-label="Serial port"
			value={String(session.selectedPortIndex)}
			disabled={transportLocked || !session.serialSupported}
			onchange={handlePortChange}
		>
			{#if session.ports.length === 0}
				<option value="-1">No port</option>
			{:else}
				{#if session.selectedPortIndex === -1}
					<option value="-1">Select port</option>
				{/if}
				{#each session.ports as entry, index (index)}
					<option value={String(index)}>{entry.label}</option>
				{/each}
			{/if}
		</select>
		<button
			type="button"
			class={cn(buttonVariants({ variant: 'outline', size: 'icon-sm' }))}
			aria-label="Add port"
			disabled={transportLocked || !session.serialSupported}
			onclick={() => void session.addPort()}
		>
			<Plus />
		</button>
	{:else if session.connectedTarget}
		<button
			type="button"
			data-testid="bridge-target-chip"
			class={cn(
				buttonVariants({ variant: 'outline', size: 'sm' }),
				'gap-1.5 font-mono tabular-nums'
			)}
			aria-expanded={session.setupOpen}
			onclick={() => session.toggleSetupOpen()}
		>
			<span>{session.connectedTarget.host} · {session.connectedTarget.slot}</span>
			{#if session.targetMismatch}
				<Badge variant="warning">Rerun</Badge>
			{/if}
		</button>
	{/if}

	{#if session.status.kind === 'connecting'}
		<button
			type="button"
			class={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
			onclick={() => void session.cancel()}
		>
			Cancel
		</button>
	{:else if session.connected}
		<button
			type="button"
			class={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
			onclick={() => void session.disconnect()}
		>
			Disconnect
		</button>
	{:else}
		<button
			type="button"
			class={cn(buttonVariants({ variant: 'default', size: 'sm' }))}
			disabled={!canConnect}
			onclick={() => session.connect()}
		>
			Connect
		</button>
	{/if}

	<Badge variant={statusView.variant} class="font-mono tabular-nums" data-testid="session-status">
		{statusView.label}
	</Badge>

	{#if session.status.kind === 'error'}
		<button
			type="button"
			class={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
			onclick={() => session.retry()}
		>
			Retry
		</button>
	{/if}

	<button
		type="button"
		class={cn(buttonVariants({ variant: session.paused ? 'secondary' : 'outline', size: 'sm' }))}
		aria-pressed={session.paused}
		disabled={!session.connected}
		onclick={() => session.togglePaused()}
	>
		{#if session.paused}
			<Play />
		{:else}
			<Pause />
		{/if}
		{session.paused ? 'Resume' : 'Pause'}
	</button>

	<select
		class="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground tabular-nums shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
		aria-label="Interval"
		value={String(session.intervalMs)}
		onchange={handleIntervalChange}
	>
		{#each POLL_INTERVALS as interval (interval)}
			<option value={String(interval)}>{interval} ms</option>
		{/each}
	</select>

	<button
		type="button"
		class={cn(buttonVariants({ variant: 'outline', size: 'icon-sm' }))}
		aria-label="Refresh"
		disabled={!session.connected}
		onclick={() => session.refresh()}
	>
		<RefreshCw />
	</button>
</div>
