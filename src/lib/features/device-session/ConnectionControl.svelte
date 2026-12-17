<script lang="ts">
	import Lock from '@lucide/svelte/icons/lock';
	import Plus from '@lucide/svelte/icons/plus';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import Settings from '@lucide/svelte/icons/settings';
	import X from '@lucide/svelte/icons/x';
	import {
		DEFAULT_OGP_PORT,
		normalizeDeviceHost,
		parseDevicePort,
		parseDeviceSlot
	} from '$lib/contracts/device-api';
	import { buttonVariants } from '$lib/components/ui/button';
	import { ButtonGroup } from '$lib/components/ui/button-group';
	import {
		Dialog,
		DialogClose,
		DialogContent,
		DialogTitle,
		DialogTrigger
	} from '$lib/components/ui/dialog';
	import { Input } from '$lib/components/ui/input';
	import { cn } from '$lib/utils';
	import type { DeviceSession } from './session.svelte';
	import { formatSessionStatusLabel } from './status-labels';
	import { DEFAULT_POLL_INTERVAL_MS, POLL_INTERVALS, type PollIntervalMs } from './types';

	let { session }: { session: DeviceSession } = $props();

	let settingsOpen = $state(false);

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
	let canConnect = $derived(
		session.mode === 'network' ? session.networkTargetValid : session.serialSupported
	);
	let canRefresh = $derived(
		session.mode === 'network'
			? session.networkTargetValid && !session.refreshing && session.status.kind !== 'connecting'
			: session.connected && !session.refreshing
	);
	let isError = $derived(session.status.kind === 'error');
	let statusLabel = $derived(formatSessionStatusLabel(session.status));
	let dotClass = $derived.by(() => {
		const kind = session.status.kind;
		if (kind === 'connected') return 'bg-primary';
		if (kind === 'connecting') return 'bg-warning';
		if (kind === 'error') return 'bg-destructive';
		return 'bg-muted-foreground/50';
	});
	let settingsTitle = $derived.by(() => {
		const parts = ['Settings'];
		const parsedPort = parseDevicePort(session.port);
		const customPort =
			session.mode === 'network' &&
			session.port.trim().length > 0 &&
			parsedPort !== null &&
			parsedPort !== DEFAULT_OGP_PORT;
		if (session.mode === 'serial') parts.push('Serial');
		if (customPort) parts.push(`:${parsedPort}`);
		if (session.intervalMs !== DEFAULT_POLL_INTERVAL_MS) {
			parts.push(formatIntervalLabel(session.intervalMs));
		}
		return parts.join(' · ');
	});

	function formatIntervalLabel(ms: PollIntervalMs): string {
		return ms === 1000 ? '1s' : `${ms}ms`;
	}

	function handleSerialPortChange(event: Event): void {
		const target = event.currentTarget as HTMLSelectElement;
		session.selectPort(Number(target.value));
	}

	function handlePortInput(event: Event): void {
		const value = (event.currentTarget as HTMLInputElement).value;
		session.setPort(value);
		if (value.trim().length === 0 || parseDevicePort(value) !== null) {
			session.commitTargetConfig();
		}
	}

	function handleSubmit(event: SubmitEvent): void {
		event.preventDefault();
		if (transportLocked || !canConnect) return;
		if (isError) {
			session.retry();
			return;
		}
		session.connect();
	}
</script>

<div
	class="flex h-8 flex-1 flex-nowrap items-center justify-end gap-1.5"
	data-testid="connection-control"
>
	<form class="flex shrink-0 items-center gap-1.5" onsubmit={handleSubmit}>
		{#if session.mode === 'serial' && session.serialSupported}
			<div class="flex shrink-0 items-center gap-1.5">
				<select
					class="h-8 w-44 shrink-0 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
					aria-label="Serial port"
					value={String(session.selectedPortIndex)}
					disabled={transportLocked}
					onchange={handleSerialPortChange}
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
					title="Add port"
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
					class="h-8 w-40 shrink-0 px-2 font-mono text-xs"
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
			</div>
		{/if}

		{#if session.status.kind === 'connecting'}
			<button
				type="button"
				data-testid="session-action"
				class={cn(
					buttonVariants({ variant: 'outline', size: 'sm' }),
					'w-24 shrink-0 justify-center'
				)}
				onclick={() => void session.cancel()}
			>
				Cancel
			</button>
		{:else if isError}
			<button
				type="button"
				data-testid="session-action"
				class={cn(
					buttonVariants({ variant: 'default', size: 'sm' }),
					'w-24 shrink-0 justify-center'
				)}
				disabled={!canConnect}
				onclick={() => session.retry()}
			>
				Retry
			</button>
		{:else if session.connected}
			<button
				type="button"
				data-testid="session-action"
				class={cn(
					buttonVariants({ variant: 'outline', size: 'sm' }),
					'w-24 shrink-0 justify-center'
				)}
				onclick={() => void session.disconnect()}
			>
				Disconnect
			</button>
		{:else}
			<button
				type="submit"
				data-testid="session-action"
				class={cn(
					buttonVariants({ variant: 'default', size: 'sm' }),
					'w-24 shrink-0 justify-center'
				)}
				disabled={!canConnect}
			>
				Connect
			</button>
		{/if}
	</form>

	<button
		type="button"
		data-landmark="session-refresh"
		data-testid="session-refresh"
		aria-label="Refresh"
		title="Refresh"
		class={cn(buttonVariants({ variant: 'outline', size: 'icon-sm' }), 'shrink-0')}
		disabled={!canRefresh}
		onclick={() => session.refresh()}
	>
		<RefreshCw class={cn('size-3.5', session.refreshing && 'animate-spin')} />
	</button>

	<Dialog bind:open={settingsOpen}>
		<DialogTrigger
			data-landmark="settings-toggle"
			data-testid="settings-toggle"
			aria-label="Settings"
			title={settingsTitle}
			class={cn(buttonVariants({ variant: 'outline', size: 'icon-sm' }), 'shrink-0')}
		>
			<Settings class="size-3.5" />
		</DialogTrigger>

		<DialogContent data-testid="settings-dialog" class="flex flex-col gap-3">
			<div class="flex items-center justify-between gap-2">
				<DialogTitle>Settings</DialogTitle>
				<DialogClose
					aria-label="Close"
					class={cn(buttonVariants({ variant: 'ghost', size: 'icon-xs' }), 'shrink-0')}
				>
					<X class="size-3.5" />
				</DialogClose>
			</div>

			<div class="flex flex-col gap-2.5 text-xs">
				{#if session.serialSupported}
					<div class="grid regmon-settings-row items-center gap-3">
						<span class="font-medium text-muted-foreground">Transport</span>
						<ButtonGroup aria-label="Transport" class="w-full">
							<button
								type="button"
								data-slot="button"
								class={cn(
									buttonVariants({
										variant: session.mode === 'network' ? 'secondary' : 'outline',
										size: 'sm'
									}),
									'flex-1 justify-center'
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
									'flex-1 justify-center'
								)}
								aria-pressed={session.mode === 'serial'}
								disabled={transportLocked}
								onclick={() => session.setMode('serial')}
							>
								Serial
							</button>
						</ButtonGroup>
					</div>
				{/if}

				{#if session.mode === 'network'}
					<div class="grid regmon-settings-row items-center gap-3">
						<label class="font-medium text-muted-foreground" for="device-port-input">Port</label>
						<Input
							id="device-port-input"
							type="text"
							inputmode="numeric"
							aria-label="Port"
							aria-invalid={portInvalid}
							placeholder={String(DEFAULT_OGP_PORT)}
							class="h-8 w-full px-2 font-mono text-xs tabular-nums"
							disabled={transportLocked}
							value={session.port}
							oninput={handlePortInput}
							onblur={() => session.commitTargetConfig()}
						/>
					</div>
				{/if}

				<div class="grid regmon-settings-row items-center gap-3">
					<span class="font-medium text-muted-foreground">Interval</span>
					<ButtonGroup aria-label="Interval" class="w-full">
						{#each POLL_INTERVALS as interval (interval)}
							<button
								type="button"
								data-slot="button"
								class={cn(
									buttonVariants({
										variant: session.intervalMs === interval ? 'secondary' : 'outline',
										size: 'sm'
									}),
									'flex-1 justify-center font-mono tabular-nums'
								)}
								aria-pressed={session.intervalMs === interval}
								onclick={() => session.setIntervalMs(interval)}
							>
								{formatIntervalLabel(interval)}
							</button>
						{/each}
					</ButtonGroup>
				</div>

				{#if !session.serverWritable}
					<div class="grid regmon-settings-row items-center gap-3">
						<span class="font-medium text-muted-foreground">Access</span>
						<div class="flex h-8 items-center gap-1.5 font-mono text-muted-foreground">
							<Lock class="size-3.5 shrink-0" />
							<span>Read-only</span>
						</div>
					</div>
				{/if}
			</div>
		</DialogContent>
	</Dialog>

	<div
		class="flex h-8 w-28 shrink-0 items-center gap-2 overflow-hidden px-1 contain-strict"
		data-landmark="session-status"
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
</div>
