<script lang="ts">
	import {
		HEX_256,
		REGISTER_COUNT,
		formatHexAddress,
		formatHexByte,
		isValidRegisterAddress
	} from '$lib/contracts/register-values';
	import { formatTimestampMs } from '$lib/features/device-session';
	import { decodeRegister, type DecodedField } from '$lib/features/register-map';
	import { Badge } from '$lib/components/ui/badge';
	import { copyToClipboard } from './clipboard';
	import { formatSpacedBin } from './inspector-edit';
	import type { MonitorModel } from './model.svelte';

	const ROWS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
	const COLS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
	const HEX_NIBBLES = [
		'0',
		'1',
		'2',
		'3',
		'4',
		'5',
		'6',
		'7',
		'8',
		'9',
		'A',
		'B',
		'C',
		'D',
		'E',
		'F'
	] as const;
	const TOOLTIP_WARMUP_MS = 150;
	const TOOLTIP_GAP_PX = 8;
	const TOOLTIP_MARGIN_PX = 8;

	interface AnchorRect {
		readonly left: number;
		readonly top: number;
		readonly right: number;
		readonly bottom: number;
		readonly width: number;
	}

	let { model }: { model: MonitorModel } = $props();

	const cellRefs: Array<HTMLButtonElement | null> = Array.from(
		{ length: REGISTER_COUNT },
		() => null
	);
	const rowHeaderRefs: Array<HTMLDivElement | null> = Array.from({ length: 16 }, () => null);
	const colHeaderRefs: Array<HTMLDivElement | null> = Array.from({ length: 16 }, () => null);

	let hoveredAddress: number | null = null;
	let activeHxRow = -1;
	let activeHxCol = -1;
	let tooltipAddress = $state<number | null>(null);
	let anchorRect = $state<AnchorRect | null>(null);
	let tooltipVisible = $state(false);
	let tooltipX = $state(0);
	let tooltipY = $state(0);
	let tooltipEl = $state<HTMLDivElement | null>(null);
	let warmupTimer: ReturnType<typeof setTimeout> | undefined;

	function syncCrosshair(address: number): void {
		const nextRow = (address >>> 4) & 0x0f;
		const nextCol = address & 0x0f;
		if (nextRow !== activeHxRow) {
			if (activeHxRow >= 0) rowHeaderRefs[activeHxRow]?.removeAttribute('data-highlighted');
			rowHeaderRefs[nextRow]?.setAttribute('data-highlighted', '');
			activeHxRow = nextRow;
		}
		if (nextCol !== activeHxCol) {
			if (activeHxCol >= 0) colHeaderRefs[activeHxCol]?.removeAttribute('data-highlighted');
			colHeaderRefs[nextCol]?.setAttribute('data-highlighted', '');
			activeHxCol = nextCol;
		}
	}

	$effect(() => {
		const selected = model.selectedAddress;
		if (hoveredAddress === null) {
			syncCrosshair(selected);
		}
	});

	$effect(() => {
		return () => {
			if (warmupTimer !== undefined) clearTimeout(warmupTimer);
		};
	});

	let hasRdl = $derived(model.registerMap.fileName !== null);

	let tooltipData = $derived.by(() => {
		if (!tooltipVisible || tooltipAddress === null) return null;
		const addr = tooltipAddress;
		const byte = model.session.frame.read(addr);
		const baseline = model.session.frame.readBaseline(addr);
		const decoded = decodeRegister(model.registerMap.catalog, addr, byte, baseline);
		const changedAt = model.session.frame.readChangedAt(addr);
		const changeCount = model.session.frame.readChanges(addr);
		const hasDiff = baseline !== null && byte !== null && baseline !== byte;
		const orderedFields = hasRdl ? sortFieldsChangedFirst(decoded.fields) : [];
		return {
			decoded,
			byte,
			baseline,
			hasDiff,
			changedAt,
			changeCount,
			previewFields: orderedFields.slice(0, 3),
			overflowCount: Math.max(0, orderedFields.length - 3)
		};
	});

	$effect(() => {
		if (!tooltipVisible || !anchorRect) return;
		void tooltipAddress;
		const tipWidth = tooltipEl?.offsetWidth ?? 260;
		const tipHeight = tooltipEl?.offsetHeight ?? 96;
		const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
		const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

		const centeredX = anchorRect.left + anchorRect.width / 2 - tipWidth / 2;
		const clampedX = Math.max(
			TOOLTIP_MARGIN_PX,
			Math.min(vw - tipWidth - TOOLTIP_MARGIN_PX, centeredX)
		);
		const aboveY = anchorRect.top - tipHeight - TOOLTIP_GAP_PX;
		const belowY = anchorRect.bottom + TOOLTIP_GAP_PX;
		const chosenY = aboveY >= TOOLTIP_MARGIN_PX ? aboveY : belowY;
		const clampedY = Math.max(
			TOOLTIP_MARGIN_PX,
			Math.min(vh - tipHeight - TOOLTIP_MARGIN_PX, chosenY)
		);
		tooltipX = Math.round(clampedX);
		tooltipY = Math.round(clampedY);
	});

	function sortFieldsChangedFirst(fields: readonly DecodedField[]): readonly DecodedField[] {
		if (fields.length <= 1) return fields;
		const changed: DecodedField[] = [];
		const unchanged: DecodedField[] = [];
		for (const field of fields) {
			if (field.changed) changed.push(field);
			else unchanged.push(field);
		}
		return [...changed, ...unchanged];
	}

	function clearWarmup(): void {
		if (warmupTimer !== undefined) {
			clearTimeout(warmupTimer);
			warmupTimer = undefined;
		}
	}

	function hideTooltip(): void {
		clearWarmup();
		hoveredAddress = null;
		syncCrosshair(model.selectedAddress);
		if (tooltipVisible) {
			tooltipVisible = false;
			tooltipAddress = null;
			anchorRect = null;
		}
	}

	function hasOpenOverlay(): boolean {
		if (typeof document === 'undefined') return false;
		return (
			document.querySelector('[data-slot="dialog-content"], [data-slot="popover-content"]') !== null
		);
	}

	function readAnchorRect(cell: HTMLButtonElement): AnchorRect {
		const rect = cell.getBoundingClientRect();
		return {
			left: rect.left,
			top: rect.top,
			right: rect.right,
			bottom: rect.bottom,
			width: rect.width
		};
	}

	function handleGridPointerOver(event: PointerEvent): void {
		if (event.pointerType === 'touch') return;
		const target = event.target as HTMLElement | null;
		const cell =
			target instanceof HTMLButtonElement && target.dataset.registerAddress !== undefined
				? target
				: target?.closest<HTMLButtonElement>('button[data-register-address]');
		if (!cell) return;
		const addr = Number(cell.dataset.registerAddress);
		if (!isValidRegisterAddress(addr)) return;
		if (hoveredAddress === addr && tooltipVisible) return;

		hoveredAddress = addr;
		syncCrosshair(addr);

		if (tooltipVisible) {
			if (hasOpenOverlay()) {
				hideTooltip();
				return;
			}
			anchorRect = readAnchorRect(cell);
			tooltipAddress = addr;
			return;
		}
		clearWarmup();
		warmupTimer = setTimeout(() => {
			warmupTimer = undefined;
			if (hoveredAddress === null || hasOpenOverlay()) return;
			const targetCell = cellRefs[hoveredAddress];
			if (!targetCell) return;
			anchorRect = readAnchorRect(targetCell);
			tooltipAddress = hoveredAddress;
			tooltipVisible = true;
		}, TOOLTIP_WARMUP_MS);
	}

	function cellAriaLabel(addr: number): string {
		const base = `Register 0x${HEX_256[addr]}`;
		const reg = hasRdl ? model.registerMap.catalog.byAddress[addr] : null;
		return reg ? `${base} ${reg.displayName ?? reg.name}` : base;
	}

	function surfaceClass(selected: boolean, diff: boolean, mapped: boolean): string {
		if (diff && selected) {
			return 'border-warning/60 bg-warning/15 font-semibold text-foreground ring-2 ring-primary';
		}
		if (diff) {
			return 'border-warning/60 bg-warning/15 font-medium text-foreground hover:bg-warning/20';
		}
		if (selected) {
			return 'border-primary bg-primary/15 font-semibold text-foreground ring-1 ring-primary';
		}
		if (hasRdl && mapped) {
			return 'border-border bg-secondary/40 text-foreground hover:bg-muted';
		}
		if (hasRdl) {
			return 'border-border/70 bg-background text-muted-foreground hover:bg-muted';
		}
		return 'border-border bg-background text-foreground hover:bg-muted';
	}

	function animationClass(pending: boolean, flashRev: number): string {
		if (pending) return ' animate-reg-pending';
		if (flashRev <= 0) return '';
		return flashRev % 2 === 1 ? ' animate-reg-flash-a' : ' animate-reg-flash-b';
	}

	function cellClass(addr: number): string {
		const selected = model.isSelected(addr);
		const diff = model.session.frame.hasDiff(addr);
		const mapped = model.registerMap.catalog.byAddress[addr] !== null;
		const live = model.session.frame.values[addr] >= 0;
		const flashRev = model.session.frame.flashRev[addr];
		const pending = model.session.hasPendingWrite(addr);
		const mismatch = model.session.getWriteOutcome(addr)?.status === 'mismatch';

		let classes =
			'relative flex h-8 w-full contain-strict items-center justify-center rounded-sm border font-mono text-xs tabular-nums outline-none select-none focus-visible:ring-2 focus-visible:ring-ring ';
		classes += surfaceClass(selected, diff, mapped);
		classes += animationClass(pending, flashRev);
		if (mismatch) classes += ' ring-2 ring-destructive';
		if (!live && !selected) classes += ' text-muted-foreground';
		return classes;
	}

	function cellDisplayText(addr: number): string {
		const pending = model.session.getPendingWrite(addr);
		if (pending) return HEX_256[pending.value & 0xff];
		const value = model.session.frame.values[addr];
		return value >= 0 ? HEX_256[value] : '--';
	}

	function nextAddressForKey(current: number, event: KeyboardEvent): number | null {
		if (event.key === 'ArrowRight') return Math.min(REGISTER_COUNT - 1, current + 1);
		if (event.key === 'ArrowLeft') return Math.max(0, current - 1);
		if (event.key === 'ArrowDown') return current + 16 < REGISTER_COUNT ? current + 16 : current;
		if (event.key === 'ArrowUp') return current - 16 >= 0 ? current - 16 : current;
		if (event.key === 'Home') return event.ctrlKey ? 0 : current - (current % 16);
		if (event.key === 'End')
			return event.ctrlKey ? REGISTER_COUNT - 1 : current - (current % 16) + 15;
		if (event.key === 'PageDown') return Math.min(REGISTER_COUNT - 1, current + 64);
		if (event.key === 'PageUp') return Math.max(0, current - 64);
		return null;
	}

	function captureCell(node: HTMLButtonElement, addr: number): { destroy(): void } {
		cellRefs[addr] = node;
		return {
			destroy() {
				cellRefs[addr] = null;
			}
		};
	}

	function captureRowHeader(node: HTMLDivElement, row: number): { destroy(): void } {
		rowHeaderRefs[row] = node;
		if (row === activeHxRow) node.setAttribute('data-highlighted', '');
		return {
			destroy() {
				rowHeaderRefs[row] = null;
			}
		};
	}

	function captureColHeader(node: HTMLDivElement, col: number): { destroy(): void } {
		colHeaderRefs[col] = node;
		if (col === activeHxCol) node.setAttribute('data-highlighted', '');
		return {
			destroy() {
				colHeaderRefs[col] = null;
			}
		};
	}

	export function focusCell(address: number): void {
		cellRefs[address]?.focus();
	}

	function handleGridKeydown(event: KeyboardEvent): void {
		hideTooltip();
		const current = model.selectedAddress;
		const hasModifier = event.ctrlKey || event.metaKey || event.altKey;
		if ((event.key === 'p' || event.key === 'P') && !hasModifier) {
			event.preventDefault();
			model.toggleWatch(current);
			return;
		}
		if ((event.key === 'c' || event.key === 'C') && !hasModifier) {
			event.preventDefault();
			const value = model.session.frame.read(current);
			const text = value !== null ? `0x${formatHexByte(value)}` : formatHexAddress(current);
			void copyToClipboard(text);
			return;
		}
		const next = nextAddressForKey(current, event);
		if (next === null) return;
		event.preventDefault();
		model.selectAddress(next);
		cellRefs[next]?.focus();
	}
</script>

<svelte:window onscroll={hideTooltip} onkeydown={hideTooltip} />
<svelte:document onvisibilitychange={() => document.hidden && hideTooltip()} />

<div
	role="grid"
	tabindex={-1}
	aria-label="Registers"
	data-testid="register-grid"
	class="h-full overflow-x-auto overflow-y-hidden rounded-md border border-border bg-card p-2 contain-layout contain-style outline-none"
	onkeydown={handleGridKeydown}
	onpointerover={handleGridPointerOver}
	onpointerleave={hideTooltip}
	onscroll={hideTooltip}
>
	<div class="flex min-w-fit flex-col gap-1">
		<div role="row" class="grid h-5 grid-cols-registers gap-1 contain-layout contain-style">
			<div role="columnheader" class="h-5"></div>
			{#each COLS as col (col)}
				<div
					use:captureColHeader={col}
					role="columnheader"
					data-grid-col={HEX_NIBBLES[col]}
					class="flex h-5 items-center justify-center rounded-xs font-mono text-xs text-muted-foreground select-none data-highlighted:bg-primary/10 data-highlighted:text-foreground"
				>
					{HEX_NIBBLES[col]}
				</div>
			{/each}
		</div>

		{#each ROWS as row (row)}
			<div role="row" class="grid h-8 grid-cols-registers gap-1 contain-strict">
				<div
					use:captureRowHeader={row}
					role="rowheader"
					data-grid-row={HEX_NIBBLES[row]}
					class="flex h-8 items-center justify-end rounded-xs pr-1 font-mono text-xs text-muted-foreground tabular-nums select-none data-highlighted:bg-primary/10 data-highlighted:text-foreground"
				>
					{HEX_NIBBLES[row]}0
				</div>
				{#each COLS as col (col)}
					{@const addr = row * 16 + col}
					<button
						use:captureCell={addr}
						type="button"
						role="gridcell"
						data-register-address={addr}
						aria-label={cellAriaLabel(addr)}
						aria-selected={model.isSelected(addr)}
						tabindex={model.isSelected(addr) ? 0 : -1}
						class={cellClass(addr)}
						onclick={() => model.selectAddress(addr)}
					>
						{#if model.isWatched(addr)}
							<span
								class="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
								aria-hidden="true"
							></span>
						{/if}
						{cellDisplayText(addr)}
						{#if model.session.frame.isTouched(addr)}
							<span
								class="absolute inset-x-1 bottom-0.5 h-0.5 rounded-full bg-muted-foreground/50"
								aria-hidden="true"
							></span>
						{/if}
					</button>
				{/each}
			</div>
		{/each}
	</div>
</div>

{#if tooltipData}
	{@const data = tooltipData}
	{#key data.decoded.address}
		<div
			bind:this={tooltipEl}
			role="tooltip"
			data-testid="grid-tooltip"
			class="regmon-tooltip rounded-md border border-border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md transition-opacity duration-100"
			style:transform={`translate3d(${tooltipX}px, ${tooltipY}px, 0)`}
		>
			<div class="flex items-center gap-1.5">
				<span class="shrink-0 font-mono font-semibold text-foreground tabular-nums">
					{data.decoded.hexAddress}
				</span>
				{#if hasRdl && data.decoded.register}
					<span class="min-w-0 flex-1 font-medium break-words text-foreground">
						{data.decoded.register.displayName ?? data.decoded.register.name}
					</span>
					{#if data.decoded.readOnly}
						<Badge variant="outline" class="shrink-0 px-1 py-0 font-mono text-xs">RO</Badge>
					{/if}
				{/if}
			</div>

			<div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono tabular-nums">
				{#if data.byte !== null}
					<span class="text-foreground">
						0x{formatHexByte(data.byte)} · {data.byte} · {formatSpacedBin(data.byte)}
					</span>
				{:else}
					<span class="text-muted-foreground">--</span>
				{/if}
				{#if data.hasDiff && data.baseline !== null && data.byte !== null}
					<Badge variant="warning" class="px-1 py-0 font-mono text-xs tabular-nums">
						0x{formatHexByte(data.baseline)} → 0x{formatHexByte(data.byte)}
					</Badge>
				{/if}
				{#if data.changedAt > 0}
					<span class="text-muted-foreground">
						{formatTimestampMs(data.changedAt)} ×{data.changeCount}
					</span>
				{/if}
			</div>

			{#if hasRdl && data.previewFields.length > 0}
				<div class="mt-1.5 flex flex-col gap-0.5 border-t border-border/60 pt-1">
					{#each data.previewFields as entry (entry.field.name)}
						<div class="flex items-baseline justify-between gap-2">
							<span class="min-w-0 break-words text-muted-foreground">
								{entry.field.displayName ?? entry.field.name}
							</span>
							<span
								class="shrink-0 font-mono break-all tabular-nums {entry.changed
									? 'font-medium text-warning-foreground'
									: 'text-foreground'}"
							>
								{#if entry.changed && entry.baselineDisplayValue !== null && entry.displayValue !== null}
									{entry.baselineDisplayValue} → {entry.displayValue}
								{:else}
									{entry.displayValue ?? '--'}
								{/if}
							</span>
						</div>
					{/each}
					{#if data.overflowCount > 0}
						<div class="font-mono text-muted-foreground">+{data.overflowCount}</div>
					{/if}
				</div>
			{/if}
		</div>
	{/key}
{/if}
