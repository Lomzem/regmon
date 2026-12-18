<script lang="ts">
	import { tick } from 'svelte';
	import Search from '@lucide/svelte/icons/search';
	import Star from '@lucide/svelte/icons/star';
	import X from '@lucide/svelte/icons/x';
	import { formatHexAddress } from '$lib/contracts/register-values';
	import { Input } from '$lib/components/ui/input';
	import { cn } from '$lib/utils';
	import type { MonitorModel } from './model.svelte';

	let {
		model,
		onSelect
	}: {
		model: MonitorModel;
		onSelect?: (address: number) => void;
	} = $props();

	let inputEl = $state<HTMLInputElement | null>(null);
	let listboxEl = $state<HTMLDivElement | null>(null);
	let query = $state('');
	let open = $state(false);
	let activeIndex = $state(0);

	let hasRdl = $derived(model.registerMap.fileName !== null);
	let hits = $derived(open ? model.registerMap.catalog.search(query) : []);

	function scrollActiveOptionIntoView(index: number): void {
		void tick().then(() => {
			const option = listboxEl?.querySelector<HTMLElement>(`[data-hit-index="${index}"]`);
			option?.scrollIntoView({ block: 'nearest' });
		});
	}

	export function focus(): void {
		inputEl?.focus();
		inputEl?.select();
		open = true;
	}

	function selectHit(address: number): void {
		model.inspectFromSearch(address);
		open = false;
		onSelect?.(address);
	}

	function clearQuery(): void {
		query = '';
		activeIndex = 0;
		inputEl?.focus();
	}

	function handleInput(event: Event): void {
		const target = event.currentTarget as HTMLInputElement;
		query = target.value;
		activeIndex = 0;
		open = true;
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			event.preventDefault();
			open = false;
			inputEl?.blur();
			return;
		}
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			open = true;
			if (hits.length > 0) {
				activeIndex = (activeIndex + 1) % hits.length;
				scrollActiveOptionIntoView(activeIndex);
			}
			return;
		}
		if (event.key === 'ArrowUp') {
			event.preventDefault();
			open = true;
			if (hits.length > 0) {
				activeIndex = (activeIndex - 1 + hits.length) % hits.length;
				scrollActiveOptionIntoView(activeIndex);
			}
			return;
		}
		if (event.key === 'Enter' && hits.length > 0) {
			event.preventDefault();
			const hit = hits[activeIndex] ?? hits[0];
			if (hit) selectHit(hit.address);
		}
	}

	function handleFocusOut(event: FocusEvent): void {
		const container = event.currentTarget as HTMLElement;
		const next = event.relatedTarget as Node | null;
		if (next && container.contains(next)) return;
		// A window or frame blur also fires focusout but leaves the input active; only close when
		// focus has really left Find.
		queueMicrotask(() => {
			if (!container.contains(document.activeElement)) open = false;
		});
	}
</script>

<div class="relative w-56 sm:w-64" onfocusout={handleFocusOut}>
	<Search
		class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
		aria-hidden="true"
	/>
	<Input
		bind:ref={inputEl}
		type="search"
		role="combobox"
		aria-label="Find register"
		aria-expanded={open}
		aria-controls="find-results"
		aria-autocomplete="list"
		placeholder={hasRdl ? 'Find' : '0x2A'}
		class="h-8 pr-7 pl-8 font-mono text-xs"
		value={query}
		onfocus={() => (open = true)}
		oninput={handleInput}
		onkeydown={handleKeydown}
	/>
	{#if query.length > 0}
		<button
			type="button"
			aria-label="Clear search"
			class="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
			onmousedown={(event) => event.preventDefault()}
			onclick={clearQuery}
		>
			<X class="size-3.5" />
		</button>
	{:else}
		<kbd
			aria-hidden="true"
			class="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded-sm border border-border bg-muted px-1 font-mono text-xs text-muted-foreground"
		>
			/
		</kbd>
	{/if}

	{#if open}
		<div
			bind:this={listboxEl}
			id="find-results"
			role="listbox"
			aria-label="Search results"
			class="absolute top-full left-0 z-30 mt-1 max-h-72 regmon-find-popover regmon-scroll overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md"
		>
			{#if hits.length === 0}
				<div class="px-2.5 py-2 text-xs text-muted-foreground">No match</div>
			{:else}
				{#each hits as hit, index (`${index}:${hit.address}`)}
					{@const watched = model.isWatched(hit.address)}
					{@const regName = hasRdl ? (hit.name ?? '') : ''}
					{@const chip = hasRdl ? (hit.matchedEnum ?? hit.matchedField) : null}
					<div
						role="option"
						data-hit-index={index}
						tabindex={-1}
						aria-selected={index === activeIndex}
						class={cn(
							'flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-xs',
							index === activeIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-muted'
						)}
						onmouseenter={() => (activeIndex = index)}
					>
						<button
							type="button"
							class="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
							onmousedown={(event) => event.preventDefault()}
							onclick={() => selectHit(hit.address)}
						>
							<span class="shrink-0 font-mono font-medium tabular-nums">
								{formatHexAddress(hit.address)}
							</span>
							<span class="min-w-0 flex-1 truncate text-foreground" title={regName || undefined}>
								{regName}
							</span>
							{#if chip}
								<span
									class="max-w-44 shrink-0 truncate rounded-sm bg-muted px-1 font-mono text-xs text-muted-foreground"
									title={chip}
								>
									{chip}
								</span>
							{/if}
						</button>
						<button
							type="button"
							aria-label={watched ? 'Unpin' : 'Pin'}
							aria-pressed={watched}
							class={cn(
								'shrink-0 rounded-sm p-1 outline-none hover:bg-background/60',
								watched ? 'text-primary' : 'text-muted-foreground'
							)}
							onmousedown={(event) => event.preventDefault()}
							onclick={(event) => {
								event.stopPropagation();
								model.toggleWatch(hit.address);
							}}
						>
							<Star class={cn('size-3.5', watched && 'fill-current')} />
						</button>
					</div>
				{/each}
			{/if}
		</div>
	{/if}
</div>
