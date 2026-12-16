<script lang="ts">
	import AlertTriangle from '@lucide/svelte/icons/triangle-alert';
	import CircleStop from '@lucide/svelte/icons/circle-stop';
	import Plug from '@lucide/svelte/icons/plug';
	import Plus from '@lucide/svelte/icons/plus';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import Terminal from '@lucide/svelte/icons/terminal';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import Upload from '@lucide/svelte/icons/upload';
	import { Effect, Either } from 'effect';
	import { DEFAULT_BRIDGE_URL, parseBridgeUrl } from '$lib/bridge/protocol';
	import { Alert, AlertDescription, AlertTitle } from '$lib/components/ui/alert';
	import { Badge } from '$lib/components/ui/badge';
	import { Button, buttonVariants } from '$lib/components/ui/button';
	import { ButtonGroup } from '$lib/components/ui/button-group';
	import { Card, CardContent } from '$lib/components/ui/card';
	import { Input } from '$lib/components/ui/input';
	import { Popover, PopoverContent, PopoverTrigger } from '$lib/components/ui/popover';
	import { Select, SelectContent, SelectItem, SelectTrigger } from '$lib/components/ui/select';
	import { Switch } from '$lib/components/ui/switch';
	import { getMonitorContext } from '$lib/monitor/context';
	import type { MonitorErrorView } from '$lib/monitor/monitor.svelte';
	import type { TransportMode } from '$lib/monitor/persistence';
	import { cn } from '$lib/utils.js';

	const monitor = getMonitorContext();
	const intervals = [250, 500, 1000, 2000, 5000] as const;
	const errorTitles: Record<MonitorErrorView['_tag'], string> = {
		SerialUnsupportedError: 'Web Serial unsupported',
		SerialSelectionError: 'Serial port selection failed',
		SerialOpenError: 'Serial connection failed',
		SerialReadError: 'Serial read error',
		SerialWriteError: 'Serial write error',
		ResponseTimeoutError: 'Register response timed out',
		TransportError: 'Bridge transport error',
		PersistenceError: 'Browser storage error',
		RdlError: 'SystemRDL parse error',
		RdlFileReadError: 'SystemRDL file read error',
		UnexpectedMonitorError: 'Unexpected monitor error'
	};

	let view = $derived(monitor.view);
	let selectedIndex = $derived(
		view.ports.findIndex((candidate) => candidate.port === view.selectedPort)
	);
	let busy = $derived(view.status === 'connecting' || view.status === 'disconnecting');
	let transportLocked = $derived(view.status === 'connected' || busy);
	let portSelectionDisabled = $derived(view.status === 'unsupported' || transportLocked);
	let bridgeUrlValid = $derived(
		Either.isRight(Effect.runSync(Effect.either(parseBridgeUrl(view.bridgeUrl))))
	);
	let canConnect = $derived(
		view.transportMode === 'bridge'
			? bridgeUrlValid && !busy
			: Boolean(view.selectedPort) && !busy && view.status !== 'unsupported'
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

	function selectTransport(mode: TransportMode): void {
		monitor.dispatch({ type: 'set-transport-mode', mode });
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

	function updateBridgeUrl(event: Event): void {
		const input = event.currentTarget as HTMLInputElement;
		monitor.dispatch({ type: 'set-bridge-url', url: input.value });
	}

	function updateBridgeToken(event: Event): void {
		const input = event.currentTarget as HTMLInputElement;
		monitor.dispatch({ type: 'set-bridge-token', token: input.value });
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
				<ButtonGroup aria-label="Connection transport">
					<Button
						variant={view.transportMode === 'serial' ? 'secondary' : 'outline'}
						aria-pressed={view.transportMode === 'serial'}
						disabled={transportLocked}
						onclick={() => selectTransport('serial')}
					>
						Web Serial
					</Button>
					<Button
						variant={view.transportMode === 'bridge' ? 'secondary' : 'outline'}
						aria-pressed={view.transportMode === 'bridge'}
						disabled={transportLocked}
						onclick={() => selectTransport('bridge')}
					>
						OGP Bridge
					</Button>
				</ButtonGroup>

				{#if view.transportMode === 'serial'}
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
				{:else}
					<div class="w-full sm:w-64">
						<Input
							type="url"
							class="font-mono text-xs"
							aria-label="Bridge WebSocket URL"
							aria-invalid={!bridgeUrlValid}
							placeholder={DEFAULT_BRIDGE_URL}
							value={view.bridgeUrl}
							disabled={transportLocked}
							oninput={updateBridgeUrl}
						/>
					</div>

					<div class="w-full sm:w-44">
						<Input
							type="password"
							class="font-mono text-xs"
							aria-label="Bridge token"
							placeholder="Token (optional)"
							value={view.bridgeToken}
							disabled={transportLocked}
							oninput={updateBridgeToken}
						/>
					</div>

					<Popover>
						<PopoverTrigger
							class={cn(buttonVariants({ variant: 'outline' }))}
							aria-label="Bridge setup instructions"
						>
							<Terminal /> Bridge setup
						</PopoverTrigger>
						<PopoverContent class="w-80 space-y-2.5 sm:w-96" align="start">
							<p class="text-sm font-medium text-foreground">Run local OGP bridge</p>
							<p class="text-xs text-muted-foreground">
								Start the Bun bridge on this machine to stream <code class="font-mono">ogreg</code>
								register dumps over localhost WebSocket:
							</p>
							<pre
								class="overflow-x-auto rounded-md border border-border bg-muted/50 p-2.5 font-mono text-xs text-foreground">bun run bridge -- --host &lt;frame-host&gt; --slot &lt;1-20&gt;</pre>
							<p class="text-xs text-muted-foreground">
								Add <code class="font-mono">--token &lt;secret&gt;</code> and enter it in the token field.
								Tokens stay in memory only and are never saved to browser storage.
							</p>
						</PopoverContent>
					</Popover>

					{#if view.status === 'connected' && view.bridgeTarget}
						<Badge variant="secondary" class="font-mono tabular-nums">
							{view.bridgeTarget.host}:{view.bridgeTarget.port} · slot {view.bridgeTarget.slot}
						</Badge>
					{/if}
				{/if}

				{#if view.status === 'connected'}
					<Button variant="outline" onclick={() => monitor.dispatch({ type: 'disconnect' })}>
						<CircleStop /> Disconnect
					</Button>
				{:else}
					<Button onclick={() => monitor.dispatch({ type: 'connect' })} disabled={!canConnect}>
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
				tabindex={-1}
				aria-hidden="true"
				onchange={loadFile}
			/>
			<Button variant="outline" size="sm" onclick={() => fileInput?.click()}>
				<Upload /> Load RDL
			</Button>

			{#if view.registerMap}
				<div
					class="flex h-8 max-w-full min-w-0 items-center overflow-hidden rounded-md border border-border bg-muted/40"
				>
					<span class="truncate px-2.5 font-mono text-xs text-foreground">
						{view.rdlFileName || view.registerMap.name}
					</span>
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
				<AlertDescription class="flex flex-wrap items-center justify-between gap-2">
					<span>
						Web Serial is not exposed by this browser or security context. Use a Chromium-based
						browser over localhost or HTTPS, or switch to the local OGP Bridge.
					</span>
					<Button variant="outline" size="sm" onclick={() => selectTransport('bridge')}>
						Switch to OGP Bridge
					</Button>
				</AlertDescription>
			</Alert>
		{/if}

		{#if view.error}
			<Alert variant="destructive">
				<AlertTriangle />
				<AlertTitle>{errorTitles[view.error._tag]}</AlertTitle>
				<AlertDescription>{formatErrorDetail(view.error)}</AlertDescription>
			</Alert>
		{/if}

		{#if view.rdlError}
			<Alert variant="destructive">
				<AlertTriangle />
				<AlertTitle>{errorTitles[view.rdlError._tag]}</AlertTitle>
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
