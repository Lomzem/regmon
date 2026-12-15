<script lang="ts">
	import AlertTriangle from '@lucide/svelte/icons/triangle-alert';
	import CircleStop from '@lucide/svelte/icons/circle-stop';
	import Plug from '@lucide/svelte/icons/plug';
	import Plus from '@lucide/svelte/icons/plus';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import Upload from '@lucide/svelte/icons/upload';
	import { Alert, AlertDescription, AlertTitle } from '$lib/components/ui/alert';
	import { Badge } from '$lib/components/ui/badge';
	import { Button } from '$lib/components/ui/button';
	import { Card, CardContent } from '$lib/components/ui/card';
	import { Select, SelectContent, SelectItem, SelectTrigger } from '$lib/components/ui/select';
	import { Switch } from '$lib/components/ui/switch';
	import { getMonitorContext } from '$lib/monitor/context';
	import type { MonitorErrorView } from '$lib/monitor/monitor.svelte';

	const monitor = getMonitorContext();
	const intervals = [250, 500, 1000, 2000, 5000] as const;

	let view = $derived(monitor.view);
	let selectedIndex = $derived(
		view.ports.findIndex((candidate) => candidate.port === view.selectedPort)
	);
	let busy = $derived(view.status === 'connecting' || view.status === 'disconnecting');
	let portSelectionDisabled = $derived(
		view.status === 'unsupported' || view.status === 'connected' || busy
	);
	let fileInput = $state<HTMLInputElement | null>(null);

	function portLabel(index: number): string {
		const info = view.ports[index]?.info;
		if (!info) return `Authorized serial device ${index + 1}`;
		const vendor = info.usbVendorId?.toString(16).padStart(4, '0').toUpperCase();
		const product = info.usbProductId?.toString(16).padStart(4, '0').toUpperCase();
		return vendor && product
			? `USB ${vendor}:${product}`
			: vendor
				? `USB VID ${vendor}`
				: `Authorized serial device ${index + 1}`;
	}

	function selectPort(value: string | null): void {
		if (portSelectionDisabled) return;
		if (value === null || value === '') {
			monitor.dispatch({ type: 'select-port', port: null });
			return;
		}
		const index = Number(value);
		monitor.dispatch({ type: 'select-port', port: view.ports[index]?.port ?? null });
	}

	function selectInterval(value: string | null): void {
		if (!value) return;
		monitor.dispatch({ type: 'set-interval', intervalMs: Number(value) });
	}

	function formatErrorDetail(error: MonitorErrorView): string {
		if (error._tag === 'RdlError') {
			return `${error.message} at ${error.line}:${error.column}`;
		}
		return error.message;
	}

	function loadFile(event: Event): void {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		monitor.dispatch({ type: 'load-rdl-file', file });
		input.value = '';
	}

	function removeRdl(): void {
		monitor.dispatch({ type: 'clear-rdl' });
		if (fileInput) fileInput.value = '';
	}
</script>

<Card>
	<CardContent class="space-y-4">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
				<div class="w-full sm:w-72">
					<Select
						value={selectedIndex < 0 ? null : String(selectedIndex)}
						onValueChange={selectPort}
						disabled={portSelectionDisabled}
					>
						<SelectTrigger class="w-full" aria-label="Authorized serial port">
							{selectedIndex < 0 ? 'Select device' : portLabel(selectedIndex)}
						</SelectTrigger>
						<SelectContent>
							{#each view.ports, index (index)}
								<SelectItem value={String(index)}>{portLabel(index)}</SelectItem>
							{/each}
						</SelectContent>
					</Select>
				</div>

				<Button
					variant="outline"
					onclick={() => monitor.dispatch({ type: 'choose-port' })}
					disabled={portSelectionDisabled}
				>
					<Plus /> Add device
				</Button>

				{#if view.status === 'connected'}
					<Button variant="outline" onclick={() => monitor.dispatch({ type: 'disconnect' })}>
						<CircleStop /> Disconnect
					</Button>
				{:else}
					<Button
						onclick={() => monitor.dispatch({ type: 'connect' })}
						disabled={!view.selectedPort || busy || view.status === 'unsupported'}
					>
						<Plug /> Connect
					</Button>
				{/if}
			</div>

			{#if view.status === 'connected'}
				<div class="flex flex-wrap items-center gap-2.5">
					<label for="poll-live" class="text-xs font-medium text-muted-foreground">
						Live polling
					</label>
					<Switch
						id="poll-live"
						checked={!view.paused}
						onCheckedChange={(checked) =>
							monitor.dispatch({ type: 'set-paused', paused: !checked })}
					/>
					<Select value={String(view.intervalMs)} onValueChange={selectInterval}>
						<SelectTrigger
							class="w-24 font-mono tabular-nums"
							size="sm"
							aria-label="Polling interval"
						>
							{view.intervalMs} ms
						</SelectTrigger>
						<SelectContent>
							{#each intervals as interval (interval)}
								<SelectItem value={String(interval)} class="font-mono tabular-nums">
									{interval} ms
								</SelectItem>
							{/each}
						</SelectContent>
					</Select>
					<Button variant="outline" size="sm" onclick={() => monitor.dispatch({ type: 'refresh' })}>
						<RefreshCw class={view.polling ? 'animate-spin' : ''} /> Refresh now
					</Button>
				</div>
			{/if}
		</div>

		<div class="flex min-w-0 flex-wrap items-center gap-2 border-t border-border pt-3">
			<input
				id="rdl-file"
				bind:this={fileInput}
				class="sr-only"
				type="file"
				accept=".rdl,.systemrdl,text/plain"
				onchange={loadFile}
			/>
			<Button variant="outline" size="sm" onclick={() => fileInput?.click()}>
				<Upload /> Load RDL
			</Button>

			{#if view.rdlFileName}
				<div
					class="flex h-8 max-w-full min-w-0 items-center overflow-hidden rounded-md border border-border bg-muted/40"
				>
					<span class="truncate px-2.5 font-mono text-xs text-foreground">{view.rdlFileName}</span>
					{#if view.rdlWarnings.length > 0}
						<Badge variant="warning" class="mr-2 font-mono tabular-nums">
							{view.rdlWarnings.length}
							{view.rdlWarnings.length === 1 ? 'warning' : 'warnings'}
						</Badge>
					{/if}
					<Button
						class="h-full rounded-none border-l border-border text-muted-foreground hover:text-foreground"
						variant="ghost"
						size="sm"
						onclick={removeRdl}
					>
						<Trash2 /> Remove RDL
					</Button>
				</div>
			{:else}
				<span class="text-xs text-muted-foreground">
					No SystemRDL map loaded. Registers show raw 8-bit values.
				</span>
			{/if}
		</div>

		{#if view.status === 'unsupported'}
			<Alert variant="destructive">
				<AlertTriangle />
				<AlertTitle>Web Serial unavailable</AlertTitle>
				<AlertDescription>
					Web Serial is not exposed by this browser or security context. Use a Chromium-based
					browser over localhost or HTTPS.
				</AlertDescription>
			</Alert>
		{/if}

		{#if view.error}
			<Alert variant="destructive">
				<AlertTriangle />
				<AlertTitle>{view.error._tag}</AlertTitle>
				<AlertDescription>{formatErrorDetail(view.error)}</AlertDescription>
			</Alert>
		{/if}

		{#if view.rdlError}
			<Alert variant="destructive">
				<AlertTriangle />
				<AlertTitle>SystemRDL error ({view.rdlError._tag})</AlertTitle>
				<AlertDescription class="font-mono text-xs tabular-nums">
					{formatErrorDetail(view.rdlError)}
				</AlertDescription>
			</Alert>
		{/if}

		{#if view.rdlWarnings.length > 0}
			<Alert variant="warning">
				<AlertTriangle />
				<AlertTitle>
					SystemRDL warnings ({view.rdlWarnings.length})
				</AlertTitle>
				<AlertDescription>
					<ul class="mt-1 space-y-1 font-mono text-xs tabular-nums">
						{#each view.rdlWarnings as warning, index (`${warning.line}:${warning.column}:${index}`)}
							<li>
								<span class="text-warning">{warning.line}:{warning.column}</span>
								<span class="mx-1.5 text-muted-foreground">[{warning.code}]</span>
								<span>{warning.message}</span>
							</li>
						{/each}
					</ul>
				</AlertDescription>
			</Alert>
		{/if}
	</CardContent>
</Card>
