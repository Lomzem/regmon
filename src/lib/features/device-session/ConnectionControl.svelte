<script lang="ts">
	import Pause from '@lucide/svelte/icons/pause';
	import Play from '@lucide/svelte/icons/play';
	import Plus from '@lucide/svelte/icons/plus';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import {
		DEFAULT_OGP_PORT,
		normalizeDeviceHost,
		parseDevicePort,
		parseDeviceSlot,
		validateDeviceTarget
	} from '$lib/contracts/device-api';
	import { buttonVariants } from '$lib/components/ui/button';
	import { ButtonGroup } from '$lib/components/ui/button-group';
	import { Input } from '$lib/components/ui/input';
	import { cn } from '$lib/utils';
	import type { DeviceSession } from './session.svelte';
	import { formatSessionStatusLabel } from './status-labels';
	import { POLL_INTERVALS, type PollIntervalMs } from './types';

	let { session }: { session: DeviceSession } = $props();

	let portOpen = $state(false);
	let portInputEl = $state<HTMLInputElement | null>(null);

	let transportLocked = $derived(session.connected || session.status.kind === 'connecting');
	let hostInvalid = $derived(
		session.host.trim().length > 0 && normalizeDeviceHost(session.host) === null
	);
	let slotInvalid = $derived(
		session.slot.trim().length > 0 && parseDeviceSlot(session.slot) === null
	);
	let portInvalid = $derived(
		session.port.trim().length > 0 && parseDevicePort(session.port) === null
	);
	let networkTargetValid = $derived(
		validateDeviceTarget({ host: session.host, port: session.port, slot: session.slot }) !== null
	);
	let canConnect = $derived(
		session.mode === 'network' ? networkTargetValid : session.serialSupported
	);
	let canPause = $derived(session.status.kind === 'connected' || session.status.kind === 'paused');
	let canRefresh = $derived(session.status.kind !== 'idle' && session.status.kind !== 'connecting');
	let isError = $derived(session.status.kind === 'error');
	let statusLabel = $derived(formatSessionStatusLabel(session.status));
	let dotClass = $derived.by(() => {
		const kind = session.status.kind;
		if (kind === 'connected') return 'bg-primary';
		if (kind === 'connecting' || kind === 'paused') return 'bg-warning';
		if (kind === 'error') return 'bg-destructive';
		return 'bg-muted-foreground/50';
	});
	let portButtonLabel = $derived.by(() => {
		const trimmed = session.port.trim();
		if (trimmed.length === 0 || trimmed === String(DEFAULT_OGP_PORT)) return 'Port';
		return `:${trimmed}`;
	});

	function formatIntervalLabel(ms: PollIntervalMs): string {
		return ms === 1000 ? '1s' : `${ms}ms`;
	}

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

	function handleSubmit(event: SubmitEvent): void {
		event.preventDefault();
		if (transportLocked || !canConnect) return;
		portOpen = false;
		session.connect();
	}

	function togglePortPopover(): void {
		portOpen = !portOpen;
		if (portOpen) {
			queueMicrotask(() => portInputEl?.focus());
		}
	}

	function handlePortFocusOut(event: FocusEvent): void {
		const container = event.currentTarget as HTMLElement;
		const next = event.relatedTarget as Node | null;
		if (next && container.contains(next)) return;
		portOpen = false;
	}

	function handlePortKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			event.preventDefault();
			portOpen = false;
		}
	}
</script>

<form
	class="flex h-8 flex-1 flex-nowrap items-center justify-end gap-1.5"
	data-testid="connection-control"
	onsubmit={handleSubmit}
>
	{#if session.serialSupported}
		<ButtonGroup aria-label="Transport" class="w-32 shrink-0">
			<button
				type="button"
				data-slot="button"
				class={cn(
					buttonVariants({
						variant: session.mode === 'network' ? 'secondary' : 'outline',
						size: 'sm'
					}),
					'w-16 justify-center px-1.5'
				)}
				aria-pressed={session.mode === 'network'}
				disabled={transportLocked}
				onclick={() => session.setMode('network')}
			>
				Network
			</button>
			<button
				type="button"
				data-slot="button"
				class={cn(
					buttonVariants({
						variant: session.mode === 'serial' ? 'secondary' : 'outline',
						size: 'sm'
					}),
					'w-16 justify-center px-1.5'
				)}
				aria-pressed={session.mode === 'serial'}
				disabled={transportLocked}
				onclick={() => session.setMode('serial')}
			>
				Serial
			</button>
		</ButtonGroup>
	{/if}

	{#if session.mode === 'serial' && session.serialSupported}
		<div class="flex shrink-0 items-center gap-1.5">
			<select
				class="h-8 w-44 shrink-0 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
				aria-label="Serial port"
				value={String(session.selectedPortIndex)}
				disabled={transportLocked}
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
				class={cn(buttonVariants({ variant: 'outline', size: 'icon-sm' }), 'shrink-0')}
				aria-label="Add port"
				disabled={transportLocked}
				onclick={() => void session.addPort()}
			>
				<Plus />
			</button>
		</div>
	{:else}
		<div class="flex shrink-0 items-center gap-1.5">
			<Input
				type="text"
				aria-label="Host"
				aria-invalid={hostInvalid}
				placeholder="10.0.0.1"
				class="h-8 w-36 shrink-0 px-2 font-mono text-xs"
				disabled={transportLocked}
				value={session.host}
				oninput={(event) => session.setHost((event.currentTarget as HTMLInputElement).value)}
				onblur={() => session.commitTargetConfig()}
			/>
			<Input
				type="text"
				inputmode="numeric"
				aria-label="Slot"
				aria-invalid={slotInvalid}
				placeholder="1"
				class="h-8 w-14 shrink-0 px-2 text-center font-mono text-xs tabular-nums"
				disabled={transportLocked}
				value={session.slot}
				oninput={(event) => session.setSlot((event.currentTarget as HTMLInputElement).value)}
				onblur={() => session.commitTargetConfig()}
			/>
			<div class="relative shrink-0" onfocusout={handlePortFocusOut}>
				<button
					type="button"
					aria-label="Port"
					aria-expanded={portOpen}
					data-testid="port-toggle"
					class={cn(
						buttonVariants({ variant: 'outline', size: 'sm' }),
						'w-14 shrink-0 justify-center overflow-hidden px-1 font-mono tabular-nums contain-strict',
						portInvalid && 'border-destructive text-destructive'
					)}
					disabled={transportLocked}
					onclick={togglePortPopover}
				>
					{#key portButtonLabel}
						<span class="w-full truncate text-center">{portButtonLabel}</span>
					{/key}
				</button>
				{#if portOpen}
					<div
						data-testid="port-popover"
						class="absolute top-full right-0 z-30 mt-1 flex w-36 flex-col gap-1.5 rounded-md border border-border bg-popover p-2 shadow-md"
					>
						<label class="text-xs font-medium text-muted-foreground" for="device-port-input">
							Port
						</label>
						<Input
							bind:ref={portInputEl}
							id="device-port-input"
							type="text"
							inputmode="numeric"
							aria-label="Port"
							aria-invalid={portInvalid}
							placeholder={String(DEFAULT_OGP_PORT)}
							class="h-8 w-full px-2 font-mono text-xs tabular-nums"
							disabled={transportLocked}
							value={session.port}
							oninput={(event) => session.setPort((event.currentTarget as HTMLInputElement).value)}
							onblur={() => session.commitTargetConfig()}
							onkeydown={handlePortKeydown}
						/>
					</div>
				{/if}
			</div>
		</div>
	{/if}

	{#if session.status.kind === 'connecting'}
		<button
			type="button"
			data-testid="session-action"
			class={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-24 shrink-0 justify-center')}
			onclick={() => void session.cancel()}
		>
			Cancel
		</button>
	{:else if session.connected}
		<button
			type="button"
			data-testid="session-action"
			class={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-24 shrink-0 justify-center')}
			onclick={() => void session.disconnect()}
		>
			Disconnect
		</button>
	{:else}
		<button
			type="submit"
			data-testid="session-action"
			class={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'w-24 shrink-0 justify-center')}
			disabled={!canConnect}
		>
			Connect
		</button>
	{/if}

	<button
		type="button"
		data-testid="session-pause"
		class={cn(
			buttonVariants({ variant: session.paused ? 'secondary' : 'outline', size: 'sm' }),
			'w-20 shrink-0 justify-start px-2 contain-strict'
		)}
		aria-pressed={session.paused}
		disabled={!canPause}
		onclick={() => session.togglePaused()}
	>
		{#if session.paused}
			<Play class="size-3.5 shrink-0" />
		{:else}
			<Pause class="size-3.5 shrink-0" />
		{/if}
		<span class="truncate text-left">{session.paused ? 'Resume' : 'Pause'}</span>
	</button>

	<button
		type="button"
		data-testid="session-refresh"
		class={cn(
			buttonVariants({ variant: 'outline', size: 'sm' }),
			'w-20 shrink-0 justify-start px-2 contain-strict'
		)}
		disabled={!canRefresh}
		onclick={() => (isError ? session.retry() : session.refreshNow())}
	>
		<RefreshCw class="size-3.5 shrink-0" />
		<span class="truncate text-left">{isError ? 'Retry' : 'Refresh'}</span>
	</button>

	<select
		class="h-8 w-20 shrink-0 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground tabular-nums shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
		aria-label="Interval"
		value={String(session.intervalMs)}
		onchange={handleIntervalChange}
	>
		{#each POLL_INTERVALS as interval (interval)}
			<option value={String(interval)}>{formatIntervalLabel(interval)}</option>
		{/each}
	</select>

	<div
		class="flex h-8 w-28 shrink-0 items-center gap-2 overflow-hidden px-1"
		data-testid="session-status"
	>
		<span class={cn('size-2 shrink-0 rounded-full', dotClass)} aria-hidden="true"></span>
		<span
			class={cn(
				'truncate font-mono text-xs tabular-nums',
				isError ? 'text-destructive' : 'text-muted-foreground'
			)}
			title={statusLabel || undefined}
		>
			{statusLabel}
		</span>
	</div>
</form>
