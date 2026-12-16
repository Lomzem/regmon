<script lang="ts">
	import {
		HEX_256,
		REGISTER_COUNT,
		formatHexAddress,
		formatHexByte
	} from '$lib/contracts/register-values';
	import { copyToClipboard } from './clipboard';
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

	let { model }: { model: MonitorModel } = $props();

	const cellRefs: Array<HTMLButtonElement | null> = Array.from(
		{ length: REGISTER_COUNT },
		() => null
	);

	function cellClass(selected: boolean, changed: boolean, mapped: boolean, live: boolean): string {
		let classes =
			'relative flex h-8 w-full contain-strict items-center justify-center rounded-sm border font-mono text-xs tabular-nums outline-none select-none focus-visible:ring-2 focus-visible:ring-ring';
		if (selected) {
			classes += ' border-primary bg-primary/15 font-semibold text-foreground ring-1 ring-primary';
		} else if (changed) {
			classes += ' animate-reg-flash font-medium text-foreground';
		} else if (mapped) {
			classes += ' border-border bg-secondary/40 text-foreground hover:bg-muted';
		} else {
			classes += ' border-border/70 bg-background text-muted-foreground hover:bg-muted';
		}
		if (!live && !selected) {
			classes += ' text-muted-foreground';
		}
		return classes;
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

	export function focusCell(address: number): void {
		cellRefs[address]?.focus();
	}

	function handleGridKeydown(event: KeyboardEvent): void {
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

<div
	role="grid"
	tabindex={-1}
	aria-label="Registers"
	data-testid="register-grid"
	class="h-full regmon-scroll overflow-x-auto rounded-md border border-border bg-card p-2 contain-layout contain-style outline-none"
	onkeydown={handleGridKeydown}
>
	<div class="flex min-w-fit flex-col gap-1">
		<div role="row" class="grid h-5 grid-cols-registers gap-1">
			<div role="columnheader" class="h-5"></div>
			{#each COLS as col (col)}
				<div
					role="columnheader"
					class="flex h-5 items-center justify-center font-mono text-xs text-muted-foreground select-none"
				>
					{HEX_NIBBLES[col]}
				</div>
			{/each}
		</div>

		{#each ROWS as row (row)}
			<div role="row" class="grid h-8 grid-cols-registers gap-1 contain-strict">
				<div
					role="rowheader"
					class="flex h-8 items-center justify-end pr-1 font-mono text-xs text-muted-foreground tabular-nums select-none"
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
						aria-label={`Register 0x${HEX_256[addr]}`}
						aria-selected={model.isSelected(addr)}
						tabindex={model.isSelected(addr) ? 0 : -1}
						title={model.registerMap.catalog.byAddress[addr]?.name}
						class={cellClass(
							model.isSelected(addr),
							model.session.frame.changed[addr],
							model.registerMap.catalog.byAddress[addr] !== null,
							model.session.frame.values[addr] >= 0
						)}
						onclick={() => model.selectAddress(addr)}
					>
						{#if model.isWatched(addr)}
							<span
								class="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
								aria-hidden="true"
							></span>
						{/if}
						{model.session.frame.values[addr] >= 0
							? HEX_256[model.session.frame.values[addr]]
							: '--'}
					</button>
				{/each}
			</div>
		{/each}
	</div>
</div>
