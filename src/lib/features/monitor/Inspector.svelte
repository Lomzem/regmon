<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import Info from '@lucide/svelte/icons/info';
	import Lock from '@lucide/svelte/icons/lock';
	import Star from '@lucide/svelte/icons/star';
	import { formatHexByte } from '$lib/contracts/register-values';
	import { formatSessionErrorLabel, formatTimestampMs } from '$lib/features/device-session';
	import {
		decodeRegister,
		formatFieldValue,
		maskWritableDraft,
		type BitOwner,
		type DecodedField,
		type FieldDefinition
	} from '$lib/features/register-map';
	import { Badge } from '$lib/components/ui/badge';
	import { buttonVariants } from '$lib/components/ui/button';
	import {
		Popover,
		PopoverClose,
		PopoverContent,
		PopoverTitle,
		PopoverTrigger
	} from '$lib/components/ui/popover';
	import { cn } from '$lib/utils';
	import { copyToClipboard, formatCopyLabel, type CopyState } from './clipboard';
	import {
		formatEventCauseGlyph,
		formatHistoryTransition,
		formatSpacedBin,
		parseBinByteInput,
		parseDecByteInput,
		parseFieldValueInput,
		parseHexByteInput
	} from './inspector-edit';
	import type { MonitorModel } from './model.svelte';

	type EditCard = 'hex' | 'dec' | 'bin';

	let { model }: { model: MonitorModel } = $props();

	let copiedTarget = $state<string | null>(null);
	let copyStatus = $state<CopyState>('idle');
	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	let infoOpen = $state(false);
	let hexInputEl = $state<HTMLInputElement | null>(null);
	let activeCard = $state<EditCard | null>(null);
	let cardInputText = $state('');
	let activeFieldInput = $state<string | null>(null);
	let fieldInputText = $state('');

	$effect(() => {
		return () => {
			if (copyTimer !== undefined) clearTimeout(copyTimer);
		};
	});

	$effect(() => {
		void model.selectedAddress;
		activeCard = null;
		cardInputText = '';
		activeFieldInput = null;
		fieldInputText = '';
		infoOpen = false;
	});

	let hasRdl = $derived(model.registerMap.fileName !== null);
	let currentByte = $derived(model.session.frame.read(model.selectedAddress));
	let baselineByte = $derived(model.session.frame.readBaseline(model.selectedAddress));
	let changedAt = $derived(model.session.frame.readChangedAt(model.selectedAddress));
	let changeCount = $derived(model.session.frame.readChanges(model.selectedAddress));
	let pending = $derived(model.session.getPendingWrite(model.selectedAddress));
	let writeOutcome = $derived(model.session.getWriteOutcome(model.selectedAddress));

	let currentDecoded = $derived(
		decodeRegister(model.registerMap.catalog, model.selectedAddress, currentByte, baselineByte)
	);
	let canEditLayout = $derived(
		model.session.mode === 'network' && model.session.serverWritable && !currentDecoded.readOnly
	);
	let canWrite = $derived(canEditLayout && model.session.canWriteNetworkTarget);
	let effectiveDraft = $derived(
		canWrite && model.draft !== null
			? maskWritableDraft(model.draft, currentByte, currentDecoded.readOnlyBitMask)
			: null
	);
	let displayByte = $derived(effectiveDraft ?? pending?.value ?? currentByte);
	let decoded = $derived(
		decodeRegister(model.registerMap.catalog, model.selectedAddress, displayByte, baselineByte)
	);
	let watched = $derived(model.isWatched(model.selectedAddress));
	let isDirty = $derived(effectiveDraft !== null);
	let isPending = $derived(pending !== null);

	$effect(() => {
		if (!canWrite) {
			activeCard = null;
			cardInputText = '';
			activeFieldInput = null;
			fieldInputText = '';
		}
	});
	let registerLabel = $derived(decoded.register?.displayName ?? decoded.register?.name ?? '');
	let formattedBin = $derived(displayByte !== null ? formatSpacedBin(displayByte) : null);
	let highNibble = $derived(decoded.bitOwners.slice(0, 4));
	let lowNibble = $derived(decoded.bitOwners.slice(4, 8));
	let hasDiff = $derived(
		baselineByte !== null && currentByte !== null && baselineByte !== currentByte
	);
	let history = $derived(model.session.events.readHistory(model.selectedAddress));
	let outcomeLabel = $derived.by(() => {
		if (!writeOutcome) return null;
		if (writeOutcome.status === 'ok') return `Wrote 0x${formatHexByte(writeOutcome.reported)}`;
		if (writeOutcome.status === 'mismatch') {
			return `≠ 0x${formatHexByte(writeOutcome.reported)}/0x${formatHexByte(writeOutcome.requested)}`;
		}
		return formatSessionErrorLabel(writeOutcome.error);
	});

	export function focusHexInput(): boolean {
		if (!canWrite || !hexInputEl) return false;
		hexInputEl.focus();
		hexInputEl.select();
		return true;
	}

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

	function bitReadOnly(bit: number): boolean {
		return ((currentDecoded.readOnlyBitMask >> bit) & 1) === 1;
	}

	function bitDraftDirty(bit: number): boolean {
		if (effectiveDraft === null || currentByte === null) return false;
		return (((effectiveDraft ^ currentByte) >> bit) & 1) === 1;
	}

	function bitBaselineDiff(bit: number): boolean {
		return ((currentDecoded.diffBitMask >> bit) & 1) === 1;
	}

	function bitHighlighted(owner: BitOwner): boolean {
		return owner.fieldIndex >= 0 && model.highlightedFieldIndex === owner.fieldIndex;
	}

	function bitValueLabel(bit: number): string {
		if (!decoded.bits) return '-';
		return decoded.bits[7 - bit] ? '1' : '0';
	}

	function formattedCardValue(card: EditCard): string {
		if (card === 'hex') return decoded.hex ?? '';
		if (card === 'dec') return decoded.dec !== null ? String(decoded.dec) : '';
		return formattedBin ?? '';
	}

	function cardValueText(card: EditCard): string {
		if (activeCard === card) return cardInputText;
		return formattedCardValue(card);
	}

	function handleDiscardDraft(): void {
		activeCard = null;
		cardInputText = '';
		activeFieldInput = null;
		fieldInputText = '';
		model.discardDraft();
	}

	function parseCardInput(card: EditCard, raw: string): number | null {
		if (card === 'hex') return parseHexByteInput(raw);
		if (card === 'dec') return parseDecByteInput(raw);
		return parseBinByteInput(raw);
	}

	function handleCardFocus(card: EditCard, event: FocusEvent): void {
		cardInputText = formattedCardValue(card);
		activeCard = card;
		(event.currentTarget as HTMLInputElement).select();
	}

	function handleCardInput(card: EditCard, event: Event): void {
		const raw = (event.currentTarget as HTMLInputElement).value;
		activeCard = card;
		cardInputText = raw;
		const parsed = parseCardInput(card, raw);
		if (parsed !== null) {
			model.setDraft(parsed);
		}
	}

	function handleCardBlur(card: EditCard): void {
		if (activeCard === card) {
			activeCard = null;
			cardInputText = '';
		}
	}

	function handleCardKeydown(card: EditCard, event: KeyboardEvent): void {
		if (event.key === 'Enter') {
			event.preventDefault();
			if (!canWrite || isPending) return;
			if (activeCard !== null && parseCardInput(activeCard, cardInputText) === null) return;
			activeCard = null;
			cardInputText = '';
			void model.commitDraft();
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			handleDiscardDraft();
			(event.currentTarget as HTMLInputElement).blur();
		}
	}

	function handleBitClick(owner: BitOwner): void {
		if (!canWrite || bitReadOnly(owner.bit)) return;
		model.toggleDraftBit(owner.bit);
	}

	function handleBitKeydown(event: KeyboardEvent): void {
		if (event.key === 'Enter' && canWrite && isDirty && !isPending) {
			event.preventDefault();
			void model.commitDraft();
		}
	}

	function fieldHexInputValue(entry: DecodedField): string {
		if (activeFieldInput === entry.field.name) return fieldInputText;
		return entry.hexValue ?? '';
	}

	function handleFieldInputFocus(entry: DecodedField, event: FocusEvent): void {
		fieldInputText = entry.hexValue ?? '';
		activeFieldInput = entry.field.name;
		(event.currentTarget as HTMLInputElement).select();
	}

	function handleFieldInputChange(entry: DecodedField, event: Event): void {
		const raw = (event.currentTarget as HTMLInputElement).value;
		activeFieldInput = entry.field.name;
		fieldInputText = raw;
		const parsed = parseFieldValueInput(raw, entry.field.width);
		if (parsed !== null) {
			model.setDraftFieldValue(entry.field, parsed);
		}
	}

	function handleFieldInputBlur(fieldName: string): void {
		if (activeFieldInput === fieldName) {
			activeFieldInput = null;
			fieldInputText = '';
		}
	}

	function handleFieldInputKeydown(entry: DecodedField, event: KeyboardEvent): void {
		if (event.key === 'Enter') {
			event.preventDefault();
			if (!canWrite || isPending) return;
			if (
				activeFieldInput === entry.field.name &&
				parseFieldValueInput(fieldInputText, entry.field.width) === null
			) {
				return;
			}
			activeFieldInput = null;
			fieldInputText = '';
			void model.commitDraft();
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			handleDiscardDraft();
			(event.currentTarget as HTMLInputElement).blur();
		}
	}

	function handleAsideKeydown(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || event.defaultPrevented || !canWrite || !isDirty || isPending) {
			return;
		}
		const target = event.target as HTMLElement | null;
		if (target?.closest('button, a, [data-slot="popover-content"]')) return;
		event.preventDefault();
		void model.commitDraft();
	}

	function cardSurfaceClass(): string {
		if (isPending) return 'animate-reg-pending border-primary/50 bg-background';
		if (isDirty) return 'border-warning bg-warning/10';
		return 'border-border bg-background';
	}

	function enumSizerText(entry: DecodedField): string {
		const max = entry.maxEnumLabel;
		if (!max) return '';
		return max.length >= 4 ? `${max} → ${max}` : `${max} (0x00)`;
	}

	function enumFormattedCurrent(entry: DecodedField): string {
		if (entry.displayValue === null) return '--';
		if (entry.enumName && entry.hexValue) return `${entry.enumName} (${entry.hexValue})`;
		return entry.displayValue;
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<aside
	data-landmark="inspector"
	data-testid="register-inspector"
	class="flex regmon-inspector-height regmon-inspector-pane flex-col gap-2.5 rounded-md border border-border bg-card p-3 contain-layout contain-style xl:sticky xl:top-14"
	onkeydown={handleAsideKeydown}
>
	<div class="flex h-10 shrink-0 items-center justify-between gap-2">
		<div class="flex h-full min-w-0 flex-1 items-center gap-2">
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
			{#if hasRdl}
				{#key model.selectedAddress}
					<span
						class="max-h-full min-w-0 flex-1 overflow-y-auto text-sm leading-5 font-medium break-words text-foreground"
						title={registerLabel || undefined}
						data-legible
					>
						{registerLabel}
					</span>
				{/key}
			{:else}
				<div class="min-w-0 flex-1"></div>
			{/if}
		</div>

		<div class="flex shrink-0 items-center gap-1">
			{#if hasRdl && decoded.register}
				<Popover bind:open={infoOpen}>
					<PopoverTrigger
						aria-label="Register info"
						title="Register info"
						data-testid="inspector-info-trigger"
						class={cn(buttonVariants({ variant: 'ghost', size: 'icon-xs' }), 'shrink-0')}
					>
						<Info />
					</PopoverTrigger>
					<PopoverContent
						side="bottom"
						align="end"
						data-testid="inspector-info-popover"
						class="regmon-info-popover regmon-scroll overflow-y-auto text-xs text-muted-foreground"
					>
						<div class="flex flex-col gap-2">
							<PopoverTitle class="break-words text-foreground" data-legible>
								{registerLabel}
							</PopoverTitle>
							<dl class="grid regmon-dl-grid gap-x-3 gap-y-1">
								<dt>Name</dt>
								<dd class="font-mono break-all text-foreground" data-legible>
									{decoded.register.name}
								</dd>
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
								<div class="break-words text-foreground" data-legible>
									{decoded.register.description}
								</div>
							{/if}

							{#each decoded.fields as entry (entry.field.name)}
								{#if entry.field.description || entry.field.encode}
									<div class="flex flex-col gap-1 border-t border-border/60 pt-1.5">
										<div class="font-mono font-medium break-words text-foreground" data-legible>
											{entry.field.name}
											{formatBitRange(entry.field)}
										</div>
										{#if entry.field.description}
											<div class="break-words">{entry.field.description}</div>
										{/if}
										{#if entry.field.encode}
											<dl class="grid regmon-dl-grid gap-x-2 gap-y-0.5 font-mono">
												{#each entry.field.encode.entries as item (item.name)}
													{@const active = entry.value === item.value}
													<dt
														class={cn(
															'rounded-xs px-1 tabular-nums',
															active && 'bg-primary/10 font-semibold text-foreground'
														)}
													>
														{formatFieldValue(item.value, entry.field.width)}
													</dt>
													<dd
														class={cn(
															'rounded-xs px-1 break-all',
															active
																? 'bg-primary/10 font-semibold text-foreground'
																: 'text-foreground'
														)}
														data-enum-value
														data-legible
													>
														{item.name}
													</dd>
												{/each}
											</dl>
										{/if}
									</div>
								{/if}
							{/each}
						</div>
					</PopoverContent>
				</Popover>
			{:else}
				<span class="invisible size-6 shrink-0" aria-hidden="true"></span>
			{/if}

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
	</div>

	<div class="grid h-12 shrink-0 grid-cols-3 gap-1.5">
		<div
			class={cn(
				'flex h-12 w-full flex-col justify-center overflow-hidden rounded-sm border px-2 py-1 contain-strict',
				cardSurfaceClass()
			)}
		>
			<div class="flex w-full items-center justify-between text-xs text-muted-foreground">
				<span>Hex</span>
				<button
					type="button"
					aria-label="Copy Hex"
					disabled={decoded.hex === null}
					class="flex size-5 items-center justify-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					onclick={(event) => {
						event.stopPropagation();
						if (decoded.hex) triggerCopy('hex', decoded.hex);
					}}
				>
					{#if copiedTarget === 'hex' && copyStatus === 'copied'}
						<Check class="size-3 text-primary" />
					{:else}
						<Copy class="size-3" />
					{/if}
				</button>
			</div>
			{#if canWrite}
				<input
					bind:this={hexInputEl}
					type="text"
					data-testid="inspector-hex-input"
					aria-label="Hex value"
					class="w-full bg-transparent font-mono text-sm font-semibold text-foreground tabular-nums outline-none"
					value={cardValueText('hex')}
					onfocus={(event) => handleCardFocus('hex', event)}
					oninput={(event) => handleCardInput('hex', event)}
					onblur={() => handleCardBlur('hex')}
					onkeydown={(event) => handleCardKeydown('hex', event)}
				/>
			{:else}
				<button
					type="button"
					disabled={decoded.hex === null}
					class="w-full text-left font-mono text-sm font-semibold text-foreground tabular-nums outline-none disabled:opacity-60"
					onclick={() => decoded.hex && triggerCopy('hex', decoded.hex)}
				>
					{copyFeedback('hex', decoded.hex ?? '--')}
				</button>
			{/if}
		</div>

		<div
			class={cn(
				'flex h-12 w-full flex-col justify-center overflow-hidden rounded-sm border px-2 py-1 contain-strict',
				cardSurfaceClass()
			)}
		>
			<div class="flex w-full items-center justify-between text-xs text-muted-foreground">
				<span>Dec</span>
				<button
					type="button"
					aria-label="Copy Dec"
					disabled={decoded.dec === null}
					class="flex size-5 items-center justify-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					onclick={(event) => {
						event.stopPropagation();
						if (decoded.dec !== null) triggerCopy('dec', String(decoded.dec));
					}}
				>
					{#if copiedTarget === 'dec' && copyStatus === 'copied'}
						<Check class="size-3 text-primary" />
					{:else}
						<Copy class="size-3" />
					{/if}
				</button>
			</div>
			{#if canWrite}
				<input
					type="text"
					inputmode="numeric"
					data-testid="inspector-dec-input"
					aria-label="Dec value"
					class="w-full bg-transparent font-mono text-sm font-semibold text-foreground tabular-nums outline-none"
					value={cardValueText('dec')}
					onfocus={(event) => handleCardFocus('dec', event)}
					oninput={(event) => handleCardInput('dec', event)}
					onblur={() => handleCardBlur('dec')}
					onkeydown={(event) => handleCardKeydown('dec', event)}
				/>
			{:else}
				<button
					type="button"
					disabled={decoded.dec === null}
					class="w-full text-left font-mono text-sm font-semibold text-foreground tabular-nums outline-none disabled:opacity-60"
					onclick={() => decoded.dec !== null && triggerCopy('dec', String(decoded.dec))}
				>
					{copyFeedback('dec', decoded.dec !== null ? String(decoded.dec) : '--')}
				</button>
			{/if}
		</div>

		<div
			class={cn(
				'flex h-12 w-full flex-col justify-center overflow-hidden rounded-sm border px-2 py-1 contain-strict',
				cardSurfaceClass()
			)}
		>
			<div class="flex w-full items-center justify-between text-xs text-muted-foreground">
				<span>Bin</span>
				<button
					type="button"
					aria-label="Copy Bin"
					disabled={formattedBin === null}
					class="flex size-5 items-center justify-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					onclick={(event) => {
						event.stopPropagation();
						if (formattedBin) triggerCopy('bin', formattedBin);
					}}
				>
					{#if copiedTarget === 'bin' && copyStatus === 'copied'}
						<Check class="size-3 text-primary" />
					{:else}
						<Copy class="size-3" />
					{/if}
				</button>
			</div>
			{#if canWrite}
				<input
					type="text"
					data-testid="inspector-bin-input"
					aria-label="Bin value"
					class="w-full bg-transparent font-mono text-xs font-semibold text-foreground tabular-nums outline-none"
					value={cardValueText('bin')}
					onfocus={(event) => handleCardFocus('bin', event)}
					oninput={(event) => handleCardInput('bin', event)}
					onblur={() => handleCardBlur('bin')}
					onkeydown={(event) => handleCardKeydown('bin', event)}
				/>
			{:else}
				<button
					type="button"
					disabled={formattedBin === null}
					class="w-full text-left font-mono text-xs font-semibold text-foreground tabular-nums outline-none disabled:opacity-60"
					onclick={() => formattedBin && triggerCopy('bin', formattedBin)}
				>
					{copyFeedback('bin', formattedBin ?? '--')}
				</button>
			{/if}
		</div>
	</div>

	<div class="flex h-11 shrink-0 items-center gap-2" data-testid="bit-grid">
		{#each [highNibble, lowNibble] as nibble, groupIndex (groupIndex)}
			<div class="grid flex-1 grid-cols-4 gap-1">
				{#each nibble as owner (owner.bit)}
					{@const ro = bitReadOnly(owner.bit)}
					{@const editable = canWrite && !ro}
					<button
						type="button"
						data-bit={owner.bit}
						aria-label={`Bit ${owner.bit}`}
						aria-disabled={canWrite && ro ? true : undefined}
						title={owner.fieldName ?? undefined}
						class={cn(
							'flex h-11 flex-col items-center justify-center rounded-sm border px-1 py-1 font-mono tabular-nums contain-strict outline-none focus-visible:ring-2 focus-visible:ring-ring',
							bitDraftDirty(owner.bit)
								? 'border-dashed border-primary bg-primary/15 text-foreground ring-1 ring-primary'
								: bitHighlighted(owner)
									? 'border-primary bg-primary/15 text-foreground ring-1 ring-primary'
									: bitBaselineDiff(owner.bit)
										? 'border-warning bg-warning/20 text-foreground'
										: 'border-border bg-background text-foreground',
							editable && 'cursor-pointer hover:bg-muted',
							canWrite && ro && 'cursor-not-allowed opacity-70'
						)}
						onclick={() => handleBitClick(owner)}
						onkeydown={handleBitKeydown}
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

	<div
		data-testid="inspector-action-strip"
		class="flex h-8 shrink-0 items-center justify-between gap-2 contain-layout"
	>
		{#if isDirty && effectiveDraft !== null}
			<div class="flex min-w-0 items-center gap-2 font-mono text-xs tabular-nums">
				<span data-testid="draft-diff" class="font-medium text-warning-foreground">
					{currentByte !== null ? `0x${formatHexByte(currentByte)}` : '--'} → 0x{formatHexByte(
						effectiveDraft
					)}
				</span>
				{#if outcomeLabel && writeOutcome && writeOutcome.status !== 'ok'}
					<span data-testid="write-status" class="font-medium text-destructive">
						{outcomeLabel}
					</span>
				{/if}
			</div>
			<div class="flex shrink-0 items-center gap-1">
				<button
					type="button"
					data-testid="write-commit"
					disabled={isPending || !canWrite}
					class={cn(
						buttonVariants({ variant: 'default', size: 'xs' }),
						'w-20 justify-center font-mono'
					)}
					onclick={() => void model.commitDraft()}
				>
					{isPending ? 'Writing' : 'Write ↵'}
				</button>
				<button
					type="button"
					data-testid="write-discard"
					disabled={isPending}
					class={cn(
						buttonVariants({ variant: 'outline', size: 'xs' }),
						'w-11 justify-center font-mono'
					)}
					onclick={handleDiscardDraft}
				>
					Esc
				</button>
			</div>
		{:else}
			<div class="flex min-w-0 items-center gap-2">
				{#if hasDiff && baselineByte !== null && currentByte !== null}
					<Badge data-testid="inspector-diff" variant="warning" class="font-mono tabular-nums">
						0x{formatHexByte(baselineByte)} → 0x{formatHexByte(currentByte)}
					</Badge>
				{/if}
				{#if changedAt > 0}
					<span class="font-mono text-xs text-muted-foreground tabular-nums">
						{formatTimestampMs(changedAt)} ×{changeCount}
					</span>
				{/if}
			</div>
			<div class="flex shrink-0 items-center justify-end font-mono text-xs tabular-nums">
				{#if outcomeLabel && writeOutcome}
					<span
						data-testid="write-status"
						class={cn(
							writeOutcome.status === 'ok' ? 'text-primary' : 'font-medium text-destructive'
						)}
					>
						{outcomeLabel}
					</span>
				{/if}
			</div>
		{/if}
	</div>

	<div
		data-landmark="inspector-history"
		data-testid="inspector-history"
		class={cn('flex min-h-0 flex-col gap-1', hasRdl ? 'h-20 shrink-0' : 'flex-1')}
	>
		<div class="flex h-4 shrink-0 items-center justify-between text-xs text-muted-foreground">
			<span class="font-medium">History</span>
			<span class="w-8 text-right font-mono tabular-nums">{history.length}</span>
		</div>
		<div
			class="min-h-0 flex-1 regmon-scroll overflow-y-auto rounded-sm border border-border bg-background font-mono text-xs"
		>
			{#if history.length === 0}
				<div
					class="flex h-full items-center justify-center font-sans text-xs text-muted-foreground"
				>
					No events
				</div>
			{:else}
				{#each history as entry, index (index)}
					{@const glyph = formatEventCauseGlyph(entry.cause)}
					{@const body = formatHistoryTransition(entry)}
					{#if canWrite && entry.from >= 0}
						<button
							type="button"
							class="flex h-5 w-full items-center justify-between gap-2 px-2 text-left hover:bg-muted"
							title={`Stage 0x${formatHexByte(entry.from)}`}
							onclick={() => model.stageHistoryValue(entry.from)}
						>
							<span class="shrink-0 text-muted-foreground tabular-nums">
								{formatTimestampMs(entry.at)}
							</span>
							<span class="min-w-0 flex-1 text-right text-foreground tabular-nums">{body}</span>
							<span class="w-3 shrink-0 text-center text-muted-foreground">{glyph}</span>
						</button>
					{:else}
						<div class="flex h-5 items-center justify-between gap-2 px-2">
							<span class="shrink-0 text-muted-foreground tabular-nums">
								{formatTimestampMs(entry.at)}
							</span>
							<span class="min-w-0 flex-1 text-right text-foreground tabular-nums">{body}</span>
							<span class="w-3 shrink-0 text-center text-muted-foreground">{glyph}</span>
						</div>
					{/if}
				{/each}
			{/if}
		</div>
	</div>

	{#if hasRdl}
		<div
			data-landmark="inspector-fields"
			data-testid="inspector-fields"
			class="flex min-h-0 flex-1 flex-col gap-1"
		>
			<div class="flex h-4 shrink-0 items-center justify-between text-xs text-muted-foreground">
				<span class="font-medium">Fields</span>
				<span class="w-8 text-right font-mono tabular-nums">{decoded.fields.length}</span>
			</div>
			<div
				role="list"
				aria-label="Fields"
				class="min-h-0 flex-1 regmon-scroll divide-y divide-border overflow-y-auto rounded-sm border border-border bg-background"
			>
				{#if !decoded.register}
					<div class="flex h-full items-center justify-center text-xs text-muted-foreground">
						Unmapped
					</div>
				{:else}
					{#each decoded.fields as entry, index (entry.field.name)}
						{@const fieldLabel = entry.field.displayName ?? entry.field.name}
						{@const copyKey = `field-${index}`}
						{@const fieldEditableLayout = canEditLayout && !entry.readOnly}
						{@const fieldEditable = canWrite && !entry.readOnly}
						{@const hasEnum = Boolean(entry.field.encode && entry.field.encode.entries.length > 0)}
						{@const showBand2 = hasEnum || fieldEditableLayout}
						<div
							role="listitem"
							data-field-name={entry.field.name}
							data-field-changed={entry.changed ? 'true' : 'false'}
							class={cn(
								'flex min-h-12 flex-col justify-center gap-0.5 px-2 py-1.5 text-xs contain-layout',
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
							<div class="grid regmon-field-band1 items-baseline gap-1.5">
								<span class="font-mono text-muted-foreground tabular-nums">
									{formatBitRange(entry.field)}
								</span>
								<span
									class="min-w-0 font-medium break-words text-foreground"
									title={entry.field.description ?? fieldLabel}
									data-legible
									data-field-label
								>
									{fieldLabel}
								</span>
								<span class="flex w-full items-center gap-1 font-mono tabular-nums">
									{#if entry.readOnly}
										<Lock class="size-3 shrink-0 text-muted-foreground" aria-label="Read-only" />
									{/if}
									{#if entry.changed && entry.baselineHexValue !== null && entry.hexValue !== null}
										<span class="text-warning-foreground">
											<span class="text-muted-foreground">{entry.baselineHexValue} → </span>
											{entry.hexValue}
										</span>
									{:else}
										<span class="text-muted-foreground">{entry.hexValue ?? '--'}</span>
									{/if}
								</span>
							</div>

							{#if showBand2}
								<div class="w-full pt-0.5">
									{#if hasEnum && entry.field.encode}
										<div class="grid w-full items-start">
											<span
												aria-hidden="true"
												class={cn(
													'pointer-events-none invisible col-start-1 row-start-1 font-mono break-all select-none',
													fieldEditableLayout && 'px-1 py-0.5'
												)}
											>
												{enumSizerText(entry)}
											</span>
											<div
												class="col-start-1 row-start-1 flex min-w-0 items-center justify-between gap-1 font-mono"
											>
												{#if fieldEditable}
													<Popover>
														<PopoverTrigger
															data-testid={`field-enum-trigger-${entry.field.name}`}
															class="min-w-0 flex-1 rounded-xs px-1 py-0.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
														>
															{#if entry.changed && entry.baselineDisplayValue !== null && entry.displayValue !== null}
																<span
																	class="block break-all text-warning-foreground"
																	data-legible
																	data-field-value
																>
																	<span class="text-muted-foreground">
																		{entry.baselineDisplayValue} →{' '}
																	</span>
																	{entry.displayValue}
																</span>
															{:else if entry.displayValue !== null}
																<span
																	class="block break-all text-foreground"
																	data-legible
																	data-field-value
																>
																	{enumFormattedCurrent(entry)}
																</span>
															{:else}
																<span class="text-muted-foreground">--</span>
															{/if}
														</PopoverTrigger>
														<PopoverContent
															side="bottom"
															align="start"
															class="regmon-enum-popover regmon-scroll overflow-y-auto p-1"
														>
															<div
																role="listbox"
																aria-label={fieldLabel}
																class="flex flex-col gap-0.5 font-mono text-xs"
															>
																{#each entry.field.encode.entries as item (item.name)}
																	<PopoverClose
																		role="option"
																		aria-selected={entry.value === item.value}
																		class={cn(
																			'flex w-full items-center justify-between gap-2 rounded-xs px-2 py-1 text-left hover:bg-muted',
																			entry.value === item.value &&
																				'bg-primary/10 font-semibold text-foreground'
																		)}
																		onclick={() =>
																			model.setDraftFieldValue(entry.field, item.value)}
																	>
																		<span class="break-all" data-enum-value data-legible>
																			{item.name}
																		</span>
																		<span class="shrink-0 text-muted-foreground tabular-nums">
																			{formatFieldValue(item.value, entry.field.width)}
																		</span>
																	</PopoverClose>
																{/each}
															</div>
														</PopoverContent>
													</Popover>
												{:else}
													<button
														type="button"
														data-testid="field-value"
														disabled={entry.displayValue === null}
														class={cn(
															'min-w-0 flex-1 text-left outline-none enabled:cursor-pointer enabled:hover:underline disabled:cursor-default',
															fieldEditableLayout && 'px-1 py-0.5'
														)}
														onclick={() =>
															entry.displayValue !== null &&
															triggerCopy(copyKey, entry.displayValue)}
													>
														{#if entry.changed && entry.baselineDisplayValue !== null && entry.displayValue !== null}
															<span
																class="block break-all text-warning-foreground"
																data-legible
																data-field-value
															>
																<span class="text-muted-foreground">
																	{entry.baselineDisplayValue} →{' '}
																</span>
																{entry.displayValue}
															</span>
														{:else if entry.displayValue !== null}
															<span
																class="block break-all text-foreground"
																data-legible
																data-field-value
															>
																{copyFeedback(copyKey, enumFormattedCurrent(entry))}
															</span>
														{:else}
															<span class="text-muted-foreground">--</span>
														{/if}
													</button>
												{/if}
											</div>
										</div>
									{:else if fieldEditableLayout}
										<div class="flex items-center justify-end gap-1.5">
											{#if entry.field.width === 1}
												<button
													type="button"
													data-testid={`field-toggle-${entry.field.name}`}
													disabled={!fieldEditable}
													aria-pressed={entry.value === 1}
													class={cn(
														buttonVariants({
															variant: entry.value === 1 ? 'secondary' : 'outline',
															size: 'xs'
														}),
														'w-10 justify-center font-mono tabular-nums'
													)}
													onclick={() =>
														fieldEditable &&
														model.setDraftFieldValue(entry.field, entry.value === 1 ? 0 : 1)}
												>
													{entry.value === null ? '--' : entry.value === 1 ? '1' : '0'}
												</button>
											{:else}
												<input
													type="text"
													data-testid={`field-input-${entry.field.name}`}
													aria-label={fieldLabel}
													disabled={!fieldEditable}
													class="h-6 w-20 rounded-sm border border-input bg-background px-1.5 text-right font-mono text-xs text-foreground tabular-nums outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
													value={fieldHexInputValue(entry)}
													onfocus={(event) => handleFieldInputFocus(entry, event)}
													oninput={(event) => handleFieldInputChange(entry, event)}
													onblur={() => handleFieldInputBlur(entry.field.name)}
													onkeydown={(event) => handleFieldInputKeydown(entry, event)}
												/>
											{/if}
										</div>
									{/if}
								</div>
							{/if}
						</div>
					{/each}
				{/if}
			</div>
		</div>
	{/if}
</aside>
