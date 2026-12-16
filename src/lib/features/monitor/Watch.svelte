<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import { formatHexAddress, formatHexByte } from '$lib/contracts/register-values';
	import { cn } from '$lib/utils';
	import type { MonitorModel } from './model.svelte';

	let { model }: { model: MonitorModel } = $props();
</script>

{#if model.watchedList.length === 0}
	<div
		data-testid="watch-empty"
		class="rounded-md border border-border bg-card px-4 py-8 text-center text-xs text-muted-foreground"
	>
		No pinned
	</div>
{:else}
	<div
		data-testid="watch-list"
		class="divide-y divide-border overflow-hidden rounded-md border border-border bg-card"
	>
		{#each model.watchedList as addr (addr)}
			{@const value = model.session.frame.values[addr]}
			{@const previous = model.session.frame.previous[addr]}
			{@const changed = model.session.frame.changed[addr]}
			{@const reg = model.registerMap.catalog.byAddress[addr]}
			<div
				class={cn(
					'relative flex items-center justify-between gap-2 px-3 py-2 text-xs',
					model.selectedAddress === addr && 'bg-primary/10',
					changed && 'animate-reg-flash'
				)}
			>
				<button
					type="button"
					class="flex min-w-0 flex-1 items-center gap-3 text-left outline-none"
					onclick={() => model.selectAddress(addr)}
				>
					<span class="shrink-0 font-mono font-medium tabular-nums">
						{formatHexAddress(addr)}
					</span>
					<span class="min-w-0 flex-1 truncate text-foreground">
						{reg?.displayName ?? reg?.name ?? '--'}
					</span>
					{#if previous >= 0 && value >= 0 && previous !== value}
						<span class="shrink-0 font-mono text-muted-foreground tabular-nums">
							0x{formatHexByte(previous)} →
						</span>
					{/if}
					<span class="shrink-0 font-mono font-semibold tabular-nums">
						{value >= 0 ? `0x${formatHexByte(value)}` : '--'}
					</span>
				</button>
				<button
					type="button"
					aria-label="Unpin"
					class="shrink-0 rounded-sm p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
					onclick={() => model.toggleWatch(addr)}
				>
					<X class="size-3.5" />
				</button>
			</div>
		{/each}
	</div>
{/if}
