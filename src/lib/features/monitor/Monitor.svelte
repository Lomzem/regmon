<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import { formatTimestampMs, formatTimestampSec } from '$lib/features/device-session';
	import { RdlControl } from '$lib/features/register-map';
	import { buttonVariants } from '$lib/components/ui/button';
	import { Tabs, TabsList, TabsTrigger } from '$lib/components/ui/tabs';
	import { cn } from '$lib/utils';
	import Find from './Find.svelte';
	import Header from './Header.svelte';
	import Inspector from './Inspector.svelte';
	import { createMonitorModel, type MonitorTab } from './model.svelte';
	import RawLog from './RawLog.svelte';
	import RegisterGrid from './RegisterGrid.svelte';
	import Watch from './Watch.svelte';

	const model = createMonitorModel();
	let findRef = $state<Find | null>(null);
	let gridRef = $state<RegisterGrid | null>(null);
	let inspectorRef = $state<Inspector | null>(null);

	let hasData = $derived(model.session.frame.hasData);
	let baselineAt = $derived(model.session.frame.baselineAt);
	let diffCount = $derived(model.session.frame.diffCount);
	let baselineTitle = $derived(
		hasData && baselineAt > 0
			? `Reset baseline (B) · ${formatTimestampMs(baselineAt)}`
			: 'Reset baseline (B)'
	);

	onMount(() => model.initBrowser());
	onDestroy(() => model.dispose());

	function handleFindSelect(address: number): void {
		void tick().then(() => {
			gridRef?.focusCell(address);
		});
	}

	function handleTabChange(next: string | null): void {
		if (next === 'registers' || next === 'watch' || next === 'log') {
			model.setActiveTab(next as MonitorTab);
		}
	}

	function isTypingTarget(target: EventTarget | null): boolean {
		if (!(target instanceof HTMLElement)) return false;
		const tag = target.tagName;
		if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
		return target.isContentEditable;
	}

	function hasOpenOverlay(): boolean {
		if (typeof document === 'undefined') return false;
		return (
			document.querySelector('[data-slot="dialog-content"], [data-slot="popover-content"]') !== null
		);
	}

	function canRefreshSession(): boolean {
		const session = model.session;
		if (session.mode === 'network') {
			return (
				session.networkTargetValid && !session.refreshing && session.status.kind !== 'connecting'
			);
		}
		return session.connected && !session.refreshing;
	}

	function handleShortcutKey(key: string, event: KeyboardEvent): void {
		if (key === '/') {
			event.preventDefault();
			findRef?.focus();
			return;
		}
		if (key === 'b' || key === 'B') {
			event.preventDefault();
			model.session.resetBaseline();
			return;
		}
		if ((key === 'r' || key === 'R') && canRefreshSession()) {
			event.preventDefault();
			model.session.refresh();
			return;
		}
		if (key === 'e' || key === 'E') {
			if (inspectorRef?.focusHexInput()) {
				event.preventDefault();
			}
		}
	}

	function handleGlobalKeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented) return;
		if (event.key === 'Escape') {
			if (!hasOpenOverlay() && model.draft !== null) {
				event.preventDefault();
				model.discardDraft();
			}
			return;
		}
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
			if (hasOpenOverlay()) return;
			event.preventDefault();
			findRef?.focus();
			return;
		}
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		if (isTypingTarget(event.target) || hasOpenOverlay()) return;
		handleShortcutKey(event.key, event);
	}
</script>

<svelte:window onkeydown={handleGlobalKeydown} />

<div class="flex min-h-screen flex-col bg-background text-foreground selection:bg-primary/25">
	<Header {model} />

	<main
		class="mx-auto flex w-full regmon-shell flex-1 flex-col gap-3 px-4 py-3 xl:flex-row xl:items-start"
	>
		<section class="flex min-w-0 flex-1 flex-col gap-2">
			<div
				class="flex flex-wrap items-center justify-between gap-2 md:h-8 md:flex-nowrap"
				data-testid="workspace-toolbar"
			>
				<div class="flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap">
					<Find bind:this={findRef} {model} onSelect={handleFindSelect} />
					<Tabs value={model.activeTab} onValueChange={handleTabChange}>
						<TabsList class="h-8 shrink-0">
							<TabsTrigger value="registers" class="h-6 w-20 justify-center px-2 text-xs">
								Registers
							</TabsTrigger>
							<TabsTrigger value="watch" class="h-6 w-24 justify-center gap-0.5 px-2 text-xs">
								<span>Watch</span>
								<span class="inline-block w-9 text-left font-mono tabular-nums">
									({model.watchedList.length})
								</span>
							</TabsTrigger>
							<TabsTrigger value="log" class="h-6 w-14 justify-center px-2 text-xs">
								Log
							</TabsTrigger>
						</TabsList>
					</Tabs>
				</div>

				<div class="flex shrink-0 items-center gap-2">
					<button
						type="button"
						data-landmark="baseline-reset"
						data-testid="baseline-reset"
						aria-label="Reset baseline"
						aria-keyshortcuts="b"
						title={baselineTitle}
						disabled={!hasData}
						class={cn(
							buttonVariants({ variant: diffCount > 0 ? 'secondary' : 'outline', size: 'sm' }),
							'h-8 regmon-baseline-chip shrink-0 justify-center overflow-hidden px-2 font-mono text-xs tabular-nums contain-strict',
							diffCount > 0 && 'border-warning/50 text-foreground'
						)}
						onclick={() => model.session.resetBaseline()}
					>
						{#if hasData && baselineAt > 0}
							{#key String(diffCount).length}
								<span class="inline-flex items-center gap-1.5">
									<RotateCcw class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
									<span>Δ {diffCount} · {formatTimestampSec(baselineAt)}</span>
								</span>
							{/key}
						{:else}
							<span class="inline-flex items-center gap-1.5">
								<RotateCcw class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
								<span>Baseline</span>
							</span>
						{/if}
					</button>
					<RdlControl registerMap={model.registerMap} />
				</div>
			</div>

			<div class="regmon-panel-viewport w-full shrink-0" data-testid="workspace-panel">
				{#if model.activeTab === 'registers'}
					<RegisterGrid bind:this={gridRef} {model} />
				{:else if model.activeTab === 'watch'}
					<Watch {model} />
				{:else}
					<RawLog {model} />
				{/if}
			</div>
		</section>

		<Inspector bind:this={inspectorRef} {model} />
	</main>
</div>
