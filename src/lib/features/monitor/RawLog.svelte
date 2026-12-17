<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import { formatHexAddress } from '$lib/contracts/register-values';
	import {
		formatIsoTimestamp,
		formatTimestampMs,
		type LogEntry,
		type RegisterEventEntry
	} from '$lib/features/device-session';
	import { buttonVariants } from '$lib/components/ui/button';
	import { ButtonGroup } from '$lib/components/ui/button-group';
	import { cn } from '$lib/utils';
	import { copyToClipboard, formatCopyLabel, type CopyState } from './clipboard';
	import ExportPopover from './ExportPopover.svelte';
	import { formatEventCauseGlyph, formatHistoryTransition } from './inspector-edit';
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

	let hasRdl = $derived(model.registerMap.fileName !== null);
	let isEvents = $derived(model.logMode === 'events');
	let totalRows = $derived(
		isEvents ? model.session.events.globalCount : model.session.log.lineCount
	);
	let totalHeight = $derived(Math.max(ROW_HEIGHT, totalRows * ROW_HEIGHT));
	let windowCount = VISIBLE_ROWS + OVERSCAN * 2;
	let startIndex = $derived(
		autoFollow
			? Math.max(0, totalRows - VISIBLE_ROWS)
			: Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
	);
	let visibleEvents = $derived.by((): readonly RegisterEventEntry[] => {
		if (!isEvents) return [];
		void model.session.events.revision;
		return model.session.events.sliceGlobal(startIndex, windowCount);
	});
	let visibleRawLines = $derived.by((): readonly LogEntry[] => {
		if (isEvents) return [];
		void model.session.log.version;
		return model.session.log.sliceLines(startIndex, windowCount);
	});
	let offsetY = $derived(startIndex * ROW_HEIGHT);
	let lastSyncedHeight = -1;

	$effect(() => {
		void model.logMode;
		scrollTop = 0;
		lastSyncedHeight = -1;
		autoFollow = true;
	});

	$effect(() => {
		const height = totalHeight;
		if (!autoFollow || !viewport || height === lastSyncedHeight) return;
		lastSyncedHeight = height;
		viewport.scrollTop = height;
	});

	function resolveRegisterName(address: number): string | null {
		if (!hasRdl) return null;
		const reg = model.registerMap.catalog.byAddress[address];
		return reg ? (reg.displayName ?? reg.name) : null;
	}

	function rawLineColor(kind: LogEntry['kind']): string {
		if (kind === 'err') return 'text-destructive';
		if (kind === 'tx') return 'text-primary';
		return 'text-foreground';
	}

	function eventTone(entry: RegisterEventEntry): string {
		if (entry.cause === 'write-error' || entry.cause === 'write-mismatch') {
			return 'text-destructive';
		}
		if (entry.cause === 'write' || entry.cause === 'remote-write') {
			return 'text-primary';
		}
		return 'text-foreground';
	}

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
		const text = isEvents
			? model.session.events.formatAllText(resolveRegisterName)
			: model.session.log.text();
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
		if (isEvents) {
			model.session.events.clear();
		} else {
			model.session.log.clear();
		}
		scrollTop = 0;
		lastSyncedHeight = -1;
		autoFollow = true;
		if (viewport) viewport.scrollTop = 0;
	}
</script>

<div class="flex h-full flex-col gap-2">
	<div class="flex h-6 shrink-0 items-center justify-between gap-2">
		<div class="flex items-center gap-2">
			<ButtonGroup aria-label="Log mode" class="shrink-0">
				<button
					type="button"
					data-slot="button"
					data-testid="log-mode-events"
					aria-pressed={isEvents}
					class={cn(
						buttonVariants({ variant: isEvents ? 'secondary' : 'outline', size: 'xs' }),
						'w-16 justify-center'
					)}
					onclick={() => model.setLogMode('events')}
				>
					Events
				</button>
				<button
					type="button"
					data-slot="button"
					data-testid="log-mode-raw"
					aria-pressed={!isEvents}
					class={cn(
						buttonVariants({ variant: !isEvents ? 'secondary' : 'outline', size: 'xs' }),
						'w-14 justify-center'
					)}
					onclick={() => model.setLogMode('raw')}
				>
					Raw
				</button>
			</ButtonGroup>
			<span class="w-24 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
				{totalRows}
				{isEvents ? 'events' : 'lines'}
			</span>
		</div>

		<div class="flex shrink-0 items-center gap-1.5">
			<ExportPopover {model} defaultScope="all" testId="log-export-trigger" />
			<button
				type="button"
				class={cn(
					buttonVariants({ variant: 'outline', size: 'xs' }),
					'w-20 shrink-0 justify-start px-2 contain-strict'
				)}
				disabled={totalRows === 0}
				onclick={handleCopy}
			>
				{#if copyState === 'copied'}
					<Check class="shrink-0" />
				{:else}
					<Copy class="shrink-0" />
				{/if}
				<span class="text-left">{formatCopyLabel(copyState)}</span>
			</button>
			<button
				type="button"
				class={cn(
					buttonVariants({ variant: 'outline', size: 'xs' }),
					'w-16 shrink-0 justify-center'
				)}
				disabled={totalRows === 0}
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
				{#if isEvents}
					{#each visibleEvents as entry (entry.seq)}
						{@const regName = resolveRegisterName(entry.address)}
						{@const glyph = formatEventCauseGlyph(entry.cause)}
						<div class="flex h-log-row items-center gap-2 px-3 whitespace-pre contain-strict">
							<span
								class="w-24 shrink-0 font-mono text-muted-foreground tabular-nums select-none"
								title={formatIsoTimestamp(entry.at)}
							>
								{formatTimestampMs(entry.at)}
							</span>
							<span class="w-10 shrink-0 font-medium text-foreground tabular-nums">
								{formatHexAddress(entry.address)}
							</span>
							{#if regName}
								<span class="text-muted-foreground">{regName}</span>
							{/if}
							<span class={cn('tabular-nums', eventTone(entry))}>
								{glyph ? `${glyph} ` : ''}{formatHistoryTransition(entry)}
							</span>
						</div>
					{/each}
				{:else}
					{#each visibleRawLines as entry, index (startIndex + index)}
						<div class="flex h-log-row items-center gap-2 px-3 whitespace-pre contain-strict">
							<span
								class="w-24 shrink-0 font-mono text-muted-foreground tabular-nums select-none"
								title={formatIsoTimestamp(entry.at)}
							>
								{formatTimestampMs(entry.at)}
							</span>
							<span class={rawLineColor(entry.kind)}>{entry.text}</span>
						</div>
					{/each}
				{/if}
			</div>
		</div>
	</div>
</div>
