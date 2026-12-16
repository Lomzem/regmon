<script lang="ts">
	import ConnectionToolbar from '$lib/components/monitor/ConnectionToolbar.svelte';
	import RegisterInspector from '$lib/components/monitor/RegisterInspector.svelte';
	import RegisterWorkspace from '$lib/components/monitor/RegisterWorkspace.svelte';
	import { setMonitorContext } from '$lib/monitor/context';
	import { BrowserMonitor } from '$lib/monitor/monitor.svelte';
	import { cn } from '$lib/utils.js';
	import { onDestroy } from 'svelte';

	const monitor = new BrowserMonitor();
	setMonitorContext(monitor);

	let view = $derived(monitor.view);
	let statusLabel = $derived(
		view.status === 'connected'
			? view.paused
				? 'Paused'
				: 'Live'
			: view.status === 'connecting'
				? 'Connecting'
				: view.status === 'disconnecting'
					? 'Disconnecting'
					: view.status === 'unsupported'
						? 'Unsupported'
						: 'Disconnected'
	);
	let statusDotClass = $derived(
		view.status === 'connected'
			? view.paused
				? 'bg-warning'
				: 'bg-primary'
			: view.status === 'connecting' || view.status === 'disconnecting'
				? 'bg-warning'
				: view.status === 'unsupported'
					? 'bg-destructive'
					: 'bg-muted-foreground/60'
	);
	let lastUpdated = $derived(
		view.snapshotAt === null
			? null
			: new Date(view.snapshotAt).toLocaleTimeString([], {
					hour12: false,
					hour: '2-digit',
					minute: '2-digit',
					second: '2-digit'
				})
	);

	onDestroy(() => monitor.close());
</script>

<svelte:head>
	<title>Regmon · Browser Register Monitor</title>
	<meta
		name="description"
		content="Local Web Serial and OGP bridge diagnostic console for inspecting 256-byte 8-bit device registers."
	/>
</svelte:head>

<main class="min-h-screen bg-background text-foreground selection:bg-primary/25">
	<div class="mx-auto flex min-h-screen w-full max-w-7xl flex-col gap-4 px-4 py-5 sm:px-6 lg:py-8">
		<header class="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
			<div class="flex items-baseline gap-3">
				<h1 class="font-mono text-lg font-semibold tracking-tight text-foreground">regmon</h1>
				<p class="text-xs text-muted-foreground">8-bit register console</p>
			</div>
			<div class="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
				{#if view.bridgeTarget}
					<span class="font-mono tabular-nums">
						{view.bridgeTarget.host}:{view.bridgeTarget.port} · slot {view.bridgeTarget.slot}
					</span>
				{/if}
				{#if view.registerMap}
					<span class="font-mono tabular-nums">
						{view.registerMap.registers.length} mapped
					</span>
				{/if}
				{#if lastUpdated}
					<span class="font-mono tabular-nums">Snapshot {lastUpdated}</span>
				{/if}
				<span
					role="status"
					aria-live="polite"
					class="inline-flex items-center gap-2 rounded-sm border border-border bg-card px-2.5 py-1 font-mono text-xs text-foreground"
				>
					<span class={cn('size-2 rounded-full', statusDotClass)} aria-hidden="true"></span>
					{statusLabel}
				</span>
			</div>
		</header>

		<ConnectionToolbar />
		<RegisterWorkspace />
		<RegisterInspector />
	</div>
</main>
