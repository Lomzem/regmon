<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import { formatHexAddress, formatHexByte } from '$lib/contracts/register-values';
	import { formatTimestampMs } from '$lib/features/device-session';
	import { cn } from '$lib/utils';
	import type { MonitorModel } from './model.svelte';

	let { model }: { model: MonitorModel } = $props();

	let hasRdl = $derived(model.registerMap.fileName !== null);

	function flashClass(flashRev: number): string | undefined {
		if (flashRev <= 0) return undefined;
		return flashRev % 2 === 1 ? 'animate-reg-flash-a' : 'animate-reg-flash-b';
	}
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
				{@const baseline = model.session.frame.baseline[addr]}
				{@const hasDiff = model.session.frame.hasDiff(addr)}
				{@const changedAt = model.session.frame.readChangedAt(addr)}
				{@const changes = model.session.frame.readChanges(addr)}
				{@const flashRev = model.session.frame.flashRev[addr]}
				{@const reg = hasRdl ? model.registerMap.catalog.byAddress[addr] : null}
				{@const regName = reg ? (reg.displayName ?? reg.name) : ''}
				<div
					class={cn(
						'relative grid regmon-watch-row items-center gap-2 px-3 py-2 text-xs',
						model.selectedAddress === addr && 'bg-primary/10',
						hasDiff && 'bg-warning/15',
						flashClass(flashRev)
					)}
				>
					<button
						type="button"
						class="col-span-5 grid grid-cols-subgrid items-center text-left outline-none"
						onclick={() => model.selectAddress(addr)}
					>
						<span class="font-mono font-medium tabular-nums">
							{formatHexAddress(addr)}
						</span>
						<span class="truncate text-foreground" title={regName || undefined}>
							{regName}
						</span>
						<span class="text-right font-mono font-semibold tabular-nums">
							{#if hasDiff && baseline >= 0 && value >= 0}
								<span class="font-normal text-muted-foreground">0x{formatHexByte(baseline)}→</span>
								0x{formatHexByte(value)}
							{:else}
								{value >= 0 ? `0x${formatHexByte(value)}` : '--'}
							{/if}
						</span>
						<span class="text-right font-mono text-muted-foreground tabular-nums">
							{changedAt > 0 ? formatTimestampMs(changedAt) : ''}
						</span>
						<span class="text-right font-mono text-muted-foreground tabular-nums">
							{changes > 0 ? `×${changes}` : ''}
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
