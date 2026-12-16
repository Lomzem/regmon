<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import Star from '@lucide/svelte/icons/star';
	import { formatHexByte } from '$lib/contracts/register-values';
	import {
		decodeRegister,
		formatFieldValue,
		type BitOwner,
		type FieldDefinition
	} from '$lib/features/register-map';
	import { Badge } from '$lib/components/ui/badge';
	import { buttonVariants } from '$lib/components/ui/button';
	import { cn } from '$lib/utils';
	import { copyToClipboard, formatCopyLabel, type CopyState } from './clipboard';
	import type { MonitorModel } from './model.svelte';

	let { model }: { model: MonitorModel } = $props();

	let copiedTarget = $state<string | null>(null);
	let copyStatus = $state<CopyState>('idle');
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	$effect(() => {
		return () => {
			if (copyTimer !== undefined) clearTimeout(copyTimer);
		};
	});

	let decoded = $derived(
		decodeRegister(
			model.registerMap.catalog,
			model.selectedAddress,
			model.session.frame.read(model.selectedAddress),
			model.session.frame.readPrevious(model.selectedAddress)
		)
	);
	let watched = $derived(model.isWatched(model.selectedAddress));
	let formattedBin = $derived(
		decoded.bin ? `${decoded.bin.slice(0, 4)} ${decoded.bin.slice(4)}` : null
	);
	let highNibble = $derived(decoded.bitOwners.slice(0, 4));
	let lowNibble = $derived(decoded.bitOwners.slice(4, 8));
	let hasDiff = $derived(
		decoded.previousByte !== null && decoded.byte !== null && decoded.previousByte !== decoded.byte
	);
	let diffLabel = $derived(
		hasDiff && decoded.previousByte !== null && decoded.byte !== null
			? `0x${formatHexByte(decoded.previousByte)} → 0x${formatHexByte(decoded.byte)}`
			: '0x00 → 0x00'
	);

	function triggerCopy(key: string, text: string): void {
		void copyToClipboard(text).then((ok) => {
			copiedTarget = key;
			copyStatus = ok ? 'copied' : 'failed';
			if (copyTimer !== undefined) clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				copyTimer = undefined;
				copiedTarget = null;
				copyStatus = 'idle';
			}, 1500);
		});
	}

	function copyFeedback(key: string, fallback: string): string {
		if (copiedTarget !== key) return fallback;
		return formatCopyLabel(copyStatus, fallback);
	}

	function formatBitRange(field: FieldDefinition): string {
		return field.highBit === field.lowBit
			? `[${field.lowBit}]`
			: `[${field.highBit}:${field.lowBit}]`;
	}

	function bitChanged(bit: number): boolean {
		return ((decoded.changedBits >> bit) & 1) === 1;
	}

	function bitHighlighted(owner: BitOwner): boolean {
		return owner.fieldIndex >= 0 && model.highlightedFieldIndex === owner.fieldIndex;
	}

	function bitValueLabel(bit: number): string {
		if (!decoded.bits) return '-';
		return decoded.bits[7 - bit] ? '1' : '0';
	}
</script>

<aside
	data-testid="register-inspector"
	class="flex w-full flex-col gap-3 rounded-md border border-border bg-card p-3 contain-layout contain-style xl:sticky xl:top-14 xl:w-96 xl:shrink-0"
>
	<div class="flex h-7 items-center justify-between gap-2">
		<div class="flex min-w-0 flex-1 items-center gap-2">
			<button
				type="button"
				aria-label="Copy address"
				class={cn(
					buttonVariants({ variant: 'outline', size: 'xs' }),
					'w-16 shrink-0 justify-center overflow-hidden font-mono tabular-nums'
				)}
				onclick={() => triggerCopy('addr', decoded.hexAddress)}
			>
				{copyFeedback('addr', decoded.hexAddress)}
			</button>
			<span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
				{decoded.register?.displayName ?? decoded.register?.name ?? '--'}
			</span>
		</div>

		<button
			type="button"
			aria-label={watched ? 'Unpin' : 'Pin'}
			aria-pressed={watched}
			class={cn(
				buttonVariants({ variant: watched ? 'secondary' : 'ghost', size: 'icon-xs' }),
				'shrink-0',
				watched && 'text-primary'
			)}
			onclick={() => model.toggleWatch(decoded.address)}
		>
			<Star class={cn(watched && 'fill-current')} />
		</button>
	</div>

	<div class="flex flex-col gap-1.5">
		<div class="grid grid-cols-3 gap-1.5">
			<button
				type="button"
				aria-label="Copy Hex"
				disabled={decoded.hex === null}
				class="flex h-12 w-full flex-col items-start justify-center overflow-hidden rounded-sm border border-border bg-background px-2 py-1 text-left contain-strict hover:bg-muted disabled:opacity-60"
				onclick={() => decoded.hex && triggerCopy('hex', decoded.hex)}
			>
				<span class="flex w-full items-center justify-between text-xs text-muted-foreground">
					<span>Hex</span>
					{#if copiedTarget === 'hex' && copyStatus === 'copied'}
						<Check class="size-3 text-primary" />
					{:else}
						<Copy class="size-3" />
					{/if}
				</span>
				<span class="w-full truncate font-mono text-sm font-semibold text-foreground tabular-nums">
					{copyFeedback('hex', decoded.hex ?? '--')}
				</span>
			</button>

			<button
				type="button"
				aria-label="Copy Dec"
				disabled={decoded.dec === null}
				class="flex h-12 w-full flex-col items-start justify-center overflow-hidden rounded-sm border border-border bg-background px-2 py-1 text-left contain-strict hover:bg-muted disabled:opacity-60"
				onclick={() => decoded.dec !== null && triggerCopy('dec', String(decoded.dec))}
			>
				<span class="flex w-full items-center justify-between text-xs text-muted-foreground">
					<span>Dec</span>
					{#if copiedTarget === 'dec' && copyStatus === 'copied'}
						<Check class="size-3 text-primary" />
					{:else}
						<Copy class="size-3" />
					{/if}
				</span>
				<span class="w-full truncate font-mono text-sm font-semibold text-foreground tabular-nums">
					{copyFeedback('dec', decoded.dec !== null ? String(decoded.dec) : '--')}
				</span>
			</button>

			<button
				type="button"
				aria-label="Copy Bin"
				disabled={formattedBin === null}
				class="flex h-12 w-full flex-col items-start justify-center overflow-hidden rounded-sm border border-border bg-background px-2 py-1 text-left contain-strict hover:bg-muted disabled:opacity-60"
				onclick={() => formattedBin && triggerCopy('bin', formattedBin)}
			>
				<span class="flex w-full items-center justify-between text-xs text-muted-foreground">
					<span>Bin</span>
					{#if copiedTarget === 'bin' && copyStatus === 'copied'}
						<Check class="size-3 text-primary" />
					{:else}
						<Copy class="size-3" />
					{/if}
				</span>
				<span class="w-full truncate font-mono text-xs font-semibold text-foreground tabular-nums">
					{copyFeedback('bin', formattedBin ?? '--')}
				</span>
			</button>
		</div>

		<div
			data-testid="inspector-diff"
			aria-hidden={!hasDiff}
			class={cn(
				'flex h-5 items-center justify-end transition-opacity contain-strict',
				hasDiff ? 'opacity-100' : 'pointer-events-none opacity-0'
			)}
		>
			<Badge variant="warning" class="font-mono tabular-nums">
				{diffLabel}
			</Badge>
		</div>
	</div>

	<div class="flex items-center gap-2" data-testid="bit-grid">
		{#each [highNibble, lowNibble] as nibble, groupIndex (groupIndex)}
			<div class="grid flex-1 grid-cols-4 gap-1">
				{#each nibble as owner (owner.bit)}
					<button
						type="button"
						data-bit={owner.bit}
						aria-label={`Bit ${owner.bit}`}
						title={owner.fieldName ?? undefined}
						class={cn(
							'flex h-11 flex-col items-center justify-center rounded-sm border px-1 py-1 font-mono tabular-nums contain-strict outline-none focus-visible:ring-2 focus-visible:ring-ring',
							bitHighlighted(owner)
								? 'border-primary bg-primary/15 text-foreground ring-1 ring-primary'
								: bitChanged(owner.bit)
									? 'border-warning bg-warning/20 text-foreground'
									: 'border-border bg-background text-foreground'
						)}
						onmouseenter={() =>
							model.setHighlightedField(owner.fieldIndex >= 0 ? owner.fieldIndex : null)}
						onmouseleave={() => model.setHighlightedField(null)}
						onfocus={() =>
							model.setHighlightedField(owner.fieldIndex >= 0 ? owner.fieldIndex : null)}
						onblur={() => model.setHighlightedField(null)}
					>
						<span class="text-xs text-muted-foreground">{owner.bit}</span>
						<span class="text-xs font-semibold">{bitValueLabel(owner.bit)}</span>
					</button>
				{/each}
			</div>
		{/each}
	</div>

	<div class="flex flex-col gap-1">
		<div class="flex h-4 items-center justify-between text-xs text-muted-foreground">
			<span class="font-medium">Fields</span>
			<span class="w-8 text-right font-mono tabular-nums">{decoded.fields.length}</span>
		</div>
		<div
			role="table"
			aria-label="Fields"
			data-testid="inspector-fields"
			class="regmon-fields-viewport divide-y divide-border overflow-y-auto rounded-sm border border-border bg-background"
		>
			{#if decoded.fields.length === 0}
				<div
					class="flex h-full items-center justify-center font-mono text-xs text-muted-foreground"
				>
					--
				</div>
			{:else}
				{#each decoded.fields as entry, index (entry.field.name)}
					{@const fieldLabel = entry.field.displayName ?? entry.field.name}
					{@const copyKey = `field-${index}`}
					{@const diffTooltip =
						entry.changed && entry.previousDisplayValue !== null && entry.displayValue !== null
							? `${entry.previousDisplayValue} → ${entry.displayValue}`
							: undefined}
					<div
						role="row"
						tabindex={-1}
						data-field-name={entry.field.name}
						data-field-changed={entry.changed ? 'true' : 'false'}
						class={cn(
							'grid h-8 regmon-field-row items-center gap-1.5 px-2 text-xs',
							model.highlightedFieldIndex === index
								? 'bg-primary/10'
								: entry.changed
									? 'bg-warning/15'
									: undefined
						)}
						onmouseenter={() => model.setHighlightedField(index)}
						onmouseleave={() => model.setHighlightedField(null)}
						onfocusin={() => model.setHighlightedField(index)}
						onfocusout={() => model.setHighlightedField(null)}
					>
						<span class="truncate font-mono text-muted-foreground tabular-nums">
							{formatBitRange(entry.field)}
						</span>
						<span class="truncate font-medium text-foreground" title={fieldLabel}>
							{fieldLabel}
						</span>
						<span
							data-testid="field-prev"
							aria-hidden={!entry.changed}
							title={diffTooltip}
							class={cn(
								'block h-4 w-full truncate text-right font-mono leading-4 text-muted-foreground tabular-nums transition-opacity contain-strict',
								entry.changed ? 'opacity-100' : 'pointer-events-none opacity-0 select-none'
							)}
						>
							{entry.changed && entry.previousDisplayValue !== null
								? `${entry.previousDisplayValue} →`
								: ''}
						</span>
						<button
							type="button"
							data-testid="field-value"
							disabled={entry.displayValue === null}
							title={diffTooltip ?? entry.displayValue ?? undefined}
							class={cn(
								'block h-4 w-full truncate text-right font-mono leading-4 tabular-nums contain-strict outline-none focus-visible:underline enabled:cursor-pointer enabled:hover:underline disabled:cursor-default',
								entry.changed
									? 'font-semibold text-primary'
									: entry.displayValue === null
										? 'text-muted-foreground'
										: 'text-foreground'
							)}
							onclick={() =>
								entry.displayValue !== null && triggerCopy(copyKey, entry.displayValue)}
						>
							{copyFeedback(copyKey, entry.displayValue ?? '--')}
						</button>
					</div>
				{/each}
			{/if}
		</div>
	</div>

	<details class="relative h-7 shrink-0 border-t border-border pt-2 text-xs">
		<summary class="cursor-pointer font-medium text-muted-foreground select-none">
			Details
		</summary>
		<div
			class="absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 regmon-scroll overflow-y-auto rounded-md border border-border bg-popover p-3 text-muted-foreground shadow-md"
		>
			{#if decoded.register}
				<div class="flex flex-col gap-2">
					<dl class="grid grid-cols-2 gap-x-2 gap-y-1">
						<dt>Name</dt>
						<dd class="truncate font-mono text-foreground">{decoded.register.name}</dd>
						{#if decoded.register.reset !== undefined}
							<dt>Reset</dt>
							<dd class="font-mono text-foreground tabular-nums">
								0x{formatHexByte(decoded.register.reset)}
							</dd>
						{/if}
						{#if decoded.register.softwareAccess}
							<dt>Access</dt>
							<dd class="font-mono text-foreground">{decoded.register.softwareAccess}</dd>
						{/if}
					</dl>

					{#if decoded.register.description}
						<div class="text-foreground">{decoded.register.description}</div>
					{/if}

					{#each decoded.register.fields as field (field.name)}
						{#if field.description || field.encode}
							<div class="flex flex-col gap-1 border-t border-border/60 pt-1.5">
								<div class="font-mono font-medium text-foreground">
									{field.name}
									{formatBitRange(field)}
								</div>
								{#if field.description}
									<div>{field.description}</div>
								{/if}
								{#if field.encode}
									<dl class="grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono">
										{#each field.encode.entries as item (item.name)}
											<dt class="tabular-nums">{formatFieldValue(item.value, field.width)}</dt>
											<dd class="truncate text-foreground">{item.name}</dd>
										{/each}
									</dl>
								{/if}
							</div>
						{/if}
					{/each}
				</div>
			{:else}
				<div class="font-mono">--</div>
			{/if}
		</div>
	</details>
</aside>
