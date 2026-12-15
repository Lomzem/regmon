<script lang="ts">
	import AlertTriangle from '@lucide/svelte/icons/triangle-alert';
	import Cpu from '@lucide/svelte/icons/cpu';
	import Star from '@lucide/svelte/icons/star';
	import Upload from '@lucide/svelte/icons/upload';
	import { Alert, AlertDescription, AlertTitle } from '$lib/components/ui/alert';
	import { Button } from '$lib/components/ui/button';
	import { ButtonGroup } from '$lib/components/ui/button-group';
	import {
		Dialog,
		DialogContent,
		DialogDescription,
		DialogHeader,
		DialogTitle
	} from '$lib/components/ui/dialog';
	import { ScrollArea } from '$lib/components/ui/scroll-area';
	import { Separator } from '$lib/components/ui/separator';
	import { getMonitorContext } from '$lib/monitor/context';
	import { decodeRegisterMap } from '$lib/rdl/decode';
	import { formatHexByte } from '$lib/registers/types';

	const monitor = getMonitorContext();
	const baseOptions = [
		{ value: 'hex', label: 'Hex' },
		{ value: 'decimal', label: 'Decimal' },
		{ value: 'binary', label: 'Binary' }
	] as const;

	type ValueBase = (typeof baseOptions)[number]['value'];

	let view = $derived(monitor.view);
	let address = $derived(view.selectedAddress);
	let value = $derived(address === null ? 0 : (view.snapshot?.[address] ?? 0));
	let watched = $derived(address !== null && view.watchlist.includes(address));
	let base = $state<ValueBase>('hex');
	let rdlFileInput = $state<HTMLInputElement | null>(null);
	let decoded = $derived(
		address === null || !view.registerMap
			? undefined
			: decodeRegisterMap(view.registerMap, address, value)
	);

	function formatValue(rawValue: number, bitWidth: number): string {
		if (base === 'decimal') return String(rawValue);
		if (base === 'binary') {
			return rawValue
				.toString(2)
				.padStart(bitWidth, '0')
				.replace(/\B(?=(?:[01]{4})+(?![01]))/g, ' ');
		}
		return `0x${rawValue
			.toString(16)
			.padStart(Math.ceil(bitWidth / 4), '0')
			.toUpperCase()}`;
	}

	function toggleWatchlist(): void {
		if (address === null) return;
		monitor.dispatch({
			type: 'set-watchlist',
			addresses: watched
				? view.watchlist.filter((candidate) => candidate !== address)
				: [...view.watchlist, address]
		});
	}

	function loadRdlFile(event: Event): void {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		monitor.dispatch({ type: 'load-rdl-file', file });
		input.value = '';
	}
</script>

<Dialog
	open={address !== null}
	onOpenChange={(open) => {
		if (!open) monitor.dispatch({ type: 'select-address', address: null });
	}}
>
	<DialogContent class="overflow-hidden sm:max-w-3xl">
		<DialogHeader
			class="border-b border-border pb-4 sm:grid sm:grid-cols-dialog-header sm:items-center sm:gap-x-4 sm:pr-10"
		>
			<div class="space-y-1.5">
				<DialogTitle class="flex items-center gap-2 font-mono tabular-nums">
					<Cpu class="size-4 text-primary" />
					Register {address === null ? '--' : `0x${formatHexByte(address)}`}
				</DialogTitle>
				<DialogDescription>
					{decoded?.register.displayName ?? decoded?.register.name ?? 'Raw 8-bit register'}
				</DialogDescription>
			</div>
			<Button
				class="mt-3 w-full sm:mt-0 sm:w-48"
				variant={watched ? 'secondary' : 'outline'}
				size="sm"
				onclick={toggleWatchlist}
			>
				<Star class={watched ? 'fill-current text-primary' : ''} />
				{watched ? 'Remove from watchlist' : 'Add to watchlist'}
			</Button>
		</DialogHeader>

		<div class="space-y-5">
			{#if view.rdlError}
				<Alert variant="destructive">
					<AlertTriangle />
					<AlertTitle>SystemRDL error ({view.rdlError._tag})</AlertTitle>
					<AlertDescription class="font-mono text-xs tabular-nums">
						{view.rdlError._tag === 'RdlError'
							? `${view.rdlError.message} at ${view.rdlError.line}:${view.rdlError.column}`
							: view.rdlError.message}
					</AlertDescription>
				</Alert>
			{/if}

			{#if decoded}
				<section class="space-y-3">
					<div class="flex items-center justify-between gap-2">
						<h3 class="text-sm font-semibold text-foreground">Decoded fields</h3>
						<span class="font-mono text-xs text-muted-foreground tabular-nums">
							{decoded.fields.length}
							{decoded.fields.length === 1 ? 'field' : 'fields'}
						</span>
					</div>
					<ScrollArea class={decoded.fields.length > 4 ? 'max-h-fields' : ''}>
						<div class="space-y-2.5 pr-3">
							{#each decoded.fields as field (field.field.name)}
								<div class="rounded-md border border-border bg-muted/40 p-3.5">
									<div class="flex items-start justify-between gap-3">
										<div class="min-w-0">
											<h4 class="font-mono text-sm font-medium text-foreground">
												{field.field.displayName ?? field.field.name}
											</h4>
											<p class="font-mono text-xs text-muted-foreground tabular-nums">
												[{field.field.highBit}:{field.field.lowBit}]
											</p>
										</div>
										<div class="shrink-0 text-right">
											{#if field.enumValue}
												<p class="text-sm font-semibold text-primary">
													{field.enumValue.displayName ?? field.enumValue.name}
												</p>
												<p class="font-mono text-xs text-muted-foreground tabular-nums">
													{formatValue(field.value, field.field.highBit - field.field.lowBit + 1)}
												</p>
											{:else}
												<p class="font-mono text-sm font-medium text-primary tabular-nums">
													{formatValue(field.value, field.field.highBit - field.field.lowBit + 1)}
												</p>
											{/if}
										</div>
									</div>
									{#if field.field.description}
										<p class="mt-2 text-xs leading-relaxed text-muted-foreground">
											{field.field.description}
										</p>
									{/if}
								</div>
							{:else}
								<p class="text-sm text-muted-foreground">
									No fields are defined for this register.
								</p>
							{/each}
						</div>
					</ScrollArea>
				</section>
			{:else}
				<div
					class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-dashed border-border p-4"
				>
					<p class="text-sm text-muted-foreground">
						Load a SystemRDL file to decode fields at this address.
					</p>
					<input
						bind:this={rdlFileInput}
						class="sr-only"
						type="file"
						accept=".rdl,.systemrdl,text/plain"
						onchange={loadRdlFile}
					/>
					<Button variant="outline" size="sm" onclick={() => rdlFileInput?.click()}>
						<Upload /> Load RDL
					</Button>
				</div>
			{/if}

			<Separator />

			<div
				class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/40 p-3"
			>
				<p class="font-mono text-xl font-medium text-primary tabular-nums">
					{formatValue(value, 8)}
				</p>
				<ButtonGroup aria-label="Register value base">
					{#each baseOptions as option (option.value)}
						<Button
							size="sm"
							variant={base === option.value ? 'default' : 'outline'}
							onclick={() => (base = option.value)}
							aria-pressed={base === option.value}
						>
							{option.label}
						</Button>
					{/each}
				</ButtonGroup>
			</div>
		</div>
	</DialogContent>
</Dialog>
