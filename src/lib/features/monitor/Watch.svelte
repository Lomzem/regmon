<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import { formatHexAddress, formatHexByte } from '$lib/contracts/register-values';
	import { cn } from '$lib/utils';
	import type { MonitorModel } from './model.svelte';

	let { model }: { model: MonitorModel } = $props();
</script>

<div class="h-full regmon-scroll overflow-y-auto rounded-md border border-border bg-card">
	{#if model.watchedList.length === 0}
		<div
			data-testid="watch-empty"
			class="flex h-full items-center justify-center px-4 text-xs text-muted-foreground"
		>
			No pinned
		</div>
	{:else}
		<div data-testid="watch-list" class="divide-y divide-border">
			{#each model.watchedList as addr (addr)}
				{@const value = model.session.frame.values[addr]}
				{@const previous = model.session.frame.previous[addr]}
				{@const changed = model.session.frame.changed[addr]}
				{@const hasDiff = previous >= 0 && value >= 0 && previous !== value}
				{@const reg = model.registerMap.catalog.byAddress[addr]}
				<div
					class={cn(
						'relative grid regmon-watch-row items-center gap-2 px-3 py-2 text-xs',
						model.selectedAddress === addr && 'bg-primary/10',
						changed && 'animate-reg-flash'
					)}
				>
					<button
						type="button"
						class="col-span-4 grid grid-cols-subgrid items-center text-left outline-none"
						onclick={() => model.selectAddress(addr)}
					>
						<span class="font-mono font-medium tabular-nums">
							{formatHexAddress(addr)}
						</span>
						<span class="truncate text-foreground">
							{reg?.displayName ?? reg?.name ?? '--'}
						</span>
						<span
							aria-hidden={!hasDiff}
							class={cn(
								'text-right font-mono text-muted-foreground tabular-nums transition-opacity',
								hasDiff ? 'opacity-100' : 'opacity-0'
							)}
						>
							{hasDiff ? `0x${formatHexByte(previous)} →` : '0x00 →'}
						</span>
						<span class="text-right font-mono font-semibold tabular-nums">
							{value >= 0 ? `0x${formatHexByte(value)}` : '--'}
						</span>
					</button>
					<button
						type="button"
						aria-label="Unpin"
						class="flex size-6 items-center justify-center justify-self-end rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
						onclick={() => model.toggleWatch(addr)}
					>
						<X class="size-3.5" />
					</button>
				</div>
			{/each}
		</div>
	{/if}
</div>
