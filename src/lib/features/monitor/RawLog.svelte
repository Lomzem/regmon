<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import { buttonVariants } from '$lib/components/ui/button';
	import { cn } from '$lib/utils';
	import { copyToClipboard, formatCopyLabel, type CopyState } from './clipboard';
	import type { MonitorModel } from './model.svelte';

	const ROW_HEIGHT = 20;
	const VISIBLE_ROWS = 30;
	const OVERSCAN = 4;

	let { model }: { model: MonitorModel } = $props();

	let viewport = $state<HTMLDivElement | null>(null);
	let scrollTop = $state(0);
	let autoFollow = $state(true);
	let copyState = $state<CopyState>('idle');
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	$effect(() => {
		return () => {
			if (copyTimer !== undefined) clearTimeout(copyTimer);
		};
	});

	let totalLines = $derived(model.session.log.lineCount);
	let totalHeight = $derived(Math.max(ROW_HEIGHT, totalLines * ROW_HEIGHT));
	let windowCount = VISIBLE_ROWS + OVERSCAN * 2;
	let startIndex = $derived(
		autoFollow
			? Math.max(0, totalLines - VISIBLE_ROWS)
			: Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
	);
	let visibleLines = $derived.by(() => {
		void model.session.log.version;
		return model.session.log.sliceLines(startIndex, windowCount);
	});
	let offsetY = $derived(startIndex * ROW_HEIGHT);
	let lastSyncedHeight = -1;

	$effect(() => {
		const height = totalHeight;
		if (!autoFollow || !viewport || height === lastSyncedHeight) return;
		lastSyncedHeight = height;
		viewport.scrollTop = height;
	});

	function handleScroll(event: Event): void {
		const el = event.currentTarget as HTMLDivElement;
		const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - ROW_HEIGHT * 2;
		if (atBottom) {
			autoFollow = true;
			return;
		}
		autoFollow = false;
		lastSyncedHeight = -1;
		scrollTop = el.scrollTop;
	}

	function handleCopy(): void {
		const text = model.session.log.text();
		void copyToClipboard(text).then((ok) => {
			copyState = ok ? 'copied' : 'failed';
			if (copyTimer !== undefined) clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				copyTimer = undefined;
				copyState = 'idle';
			}, 1500);
		});
	}

	function handleClear(): void {
		model.session.log.clear();
		scrollTop = 0;
		lastSyncedHeight = -1;
		autoFollow = true;
		if (viewport) viewport.scrollTop = 0;
	}
</script>

<div class="flex h-full flex-col gap-2">
	<div class="flex h-6 shrink-0 items-center justify-between gap-2">
		<span class="w-24 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
			{totalLines} lines
		</span>
		<div class="flex shrink-0 items-center gap-1.5">
			<button
				type="button"
				class={cn(
					buttonVariants({ variant: 'outline', size: 'xs' }),
					'w-20 shrink-0 justify-start px-2 contain-strict'
				)}
				disabled={totalLines === 0}
				onclick={handleCopy}
			>
				{#if copyState === 'copied'}
					<Check class="shrink-0" />
				{:else}
					<Copy class="shrink-0" />
				{/if}
				<span class="truncate text-left">{formatCopyLabel(copyState)}</span>
			</button>
			<button
				type="button"
				class={cn(
					buttonVariants({ variant: 'outline', size: 'xs' }),
					'w-16 shrink-0 justify-center'
				)}
				disabled={totalLines === 0}
				onclick={handleClear}
			>
				<Trash2 />
				Clear
			</button>
		</div>
	</div>

	<div
		bind:this={viewport}
		role="log"
		data-testid="raw-log"
		class="min-h-0 flex-1 regmon-scroll overflow-auto rounded-md border border-border bg-card font-mono text-xs contain-strict"
		onscroll={handleScroll}
	>
		<div class="relative min-w-full" style:height={`${totalHeight}px`}>
			<div class="absolute inset-x-0 top-0" style:transform={`translateY(${offsetY}px)`}>
				{#each visibleLines as line, index (index)}
					<div class="h-log-row px-3 whitespace-pre text-foreground contain-strict">
						{line}
					</div>
				{/each}
			</div>
		</div>
	</div>
</div>
