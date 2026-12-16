<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { BridgeSetup } from '$lib/features/device-session';
	import { RdlControl } from '$lib/features/register-map';
	import { Button } from '$lib/components/ui/button';
	import { Tabs, TabsList, TabsTrigger } from '$lib/components/ui/tabs';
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

	function handleGlobalKeydown(event: KeyboardEvent): void {
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
			event.preventDefault();
			findRef?.focus();
			return;
		}
		if (
			event.key === '/' &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.altKey &&
			!isTypingTarget(event.target)
		) {
			event.preventDefault();
			findRef?.focus();
		}
	}
</script>

<svelte:window onkeydown={handleGlobalKeydown} />

<div class="flex min-h-screen flex-col bg-background text-foreground selection:bg-primary/25">
	<Header {model} />
	<BridgeSetup session={model.session} />

	{#if model.session.mode === 'serial' && !model.session.serialSupported}
		<div class="border-b border-border bg-muted/50 px-4 py-1.5 text-xs">
			<div class="mx-auto flex w-full max-w-7xl items-center justify-between gap-2">
				<span class="font-medium text-foreground">Web Serial unavailable</span>
				<Button variant="outline" size="xs" onclick={() => model.session.setMode('bridge')}>
					Use bridge
				</Button>
			</div>
		</div>
	{/if}

	<main
		class="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-3 px-4 py-3 xl:flex-row xl:items-start"
	>
		<section class="flex min-w-0 flex-1 flex-col gap-2">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex min-w-0 flex-wrap items-center gap-2">
					<Find bind:this={findRef} {model} onSelect={handleFindSelect} />
					<Tabs value={model.activeTab} onValueChange={handleTabChange}>
						<TabsList class="h-8">
							<TabsTrigger value="registers" class="h-6 px-2.5 text-xs">Registers</TabsTrigger>
							<TabsTrigger value="watch" class="h-6 px-2.5 text-xs">
								Watch ({model.watchedList.length})
							</TabsTrigger>
							<TabsTrigger value="log" class="h-6 px-2.5 text-xs">Log</TabsTrigger>
						</TabsList>
					</Tabs>
				</div>
				<RdlControl registerMap={model.registerMap} />
			</div>

			{#if model.activeTab === 'registers'}
				<RegisterGrid bind:this={gridRef} {model} />
			{:else if model.activeTab === 'watch'}
				<Watch {model} />
			{:else}
				<RawLog {model} />
			{/if}
		</section>

		<Inspector {model} />
	</main>
</div>
