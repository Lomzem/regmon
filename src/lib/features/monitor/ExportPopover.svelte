<script lang="ts">
	import Download from '@lucide/svelte/icons/download';
	import X from '@lucide/svelte/icons/x';
	import { REGISTER_COUNT, formatHexAddress } from '$lib/contracts/register-values';
	import { buttonVariants } from '$lib/components/ui/button';
	import { ButtonGroup } from '$lib/components/ui/button-group';
	import {
		Popover,
		PopoverClose,
		PopoverContent,
		PopoverTitle,
		PopoverTrigger
	} from '$lib/components/ui/popover';
	import { cn } from '$lib/utils';
	import { saveTextFile } from './download';
	import {
		resolveScopeAddressSet,
		type HistoryExportFormat,
		type HistoryExportScope
	} from './history-export';
	import type { MonitorModel } from './model.svelte';

	let {
		model,
		defaultScope,
		compact = false,
		testId = 'export-trigger',
		disabled = false
	}: {
		model: MonitorModel;
		defaultScope: HistoryExportScope;
		compact?: boolean;
		testId?: string;
		disabled?: boolean;
	} = $props();

	let open = $state(false);
	let scope = $state<HistoryExportScope>('all');

	let hasData = $derived(model.session.frame.hasData);
	let hasWatches = $derived(model.watchedList.length > 0);
	let triggerDisabled = $derived(disabled || (!hasData && model.session.events.globalCount === 0));

	$effect(() => {
		if (!open) return;
		scope = defaultScope === 'watch' && !hasWatches ? 'all' : defaultScope;
	});

	$effect(() => {
		if (open && scope === 'watch' && !hasWatches) {
			scope = 'all';
		}
	});

	let scopedEventsCount = $derived.by(() => {
		if (!open) return 0;
		void model.session.events.revision;
		const addresses = resolveScopeAddressSet(scope, model.selectedAddress, model.watchedList);
		return model.session.events.collectEvents(addresses).length;
	});

	let scopedRegCount = $derived(
		scope === 'all' ? REGISTER_COUNT : scope === 'watch' ? model.watchedList.length : 1
	);

	function handleDownload(format: HistoryExportFormat): void {
		const artifact = model.exportHistory(scope, format);
		saveTextFile(artifact.name, artifact.mime, artifact.text);
		open = false;
	}
</script>

<Popover bind:open>
	{#if compact}
		<PopoverTrigger
			data-testid={testId}
			aria-label="Export"
			title="Export history"
			disabled={triggerDisabled}
			class={cn(buttonVariants({ variant: 'ghost', size: 'icon-xs' }), 'size-5 shrink-0')}
		>
			<Download class="size-3" />
		</PopoverTrigger>
	{:else}
		<PopoverTrigger
			data-testid={testId}
			disabled={triggerDisabled}
			class={cn(buttonVariants({ variant: 'outline', size: 'xs' }), 'w-20 shrink-0 justify-center')}
		>
			<Download class="size-3.5" />
			Export
		</PopoverTrigger>
	{/if}

	<PopoverContent
		side="bottom"
		align="end"
		data-testid="export-popover"
		class="flex regmon-export-popover flex-col gap-2.5"
	>
		<div class="flex items-center justify-between gap-2">
			<PopoverTitle>Export history</PopoverTitle>
			<PopoverClose
				aria-label="Close"
				class={cn(buttonVariants({ variant: 'ghost', size: 'icon-xs' }), 'shrink-0')}
			>
				<X class="size-3.5" />
			</PopoverClose>
		</div>

		<ButtonGroup aria-label="Scope" class="w-full">
			<button
				type="button"
				data-slot="button"
				data-testid="export-scope-register"
				aria-pressed={scope === 'register'}
				class={cn(
					buttonVariants({ variant: scope === 'register' ? 'secondary' : 'outline', size: 'xs' }),
					'flex-1 justify-center font-mono tabular-nums'
				)}
				onclick={() => (scope = 'register')}
			>
				{formatHexAddress(model.selectedAddress)}
			</button>
			<button
				type="button"
				data-slot="button"
				data-testid="export-scope-watch"
				aria-pressed={scope === 'watch'}
				disabled={!hasWatches}
				class={cn(
					buttonVariants({ variant: scope === 'watch' ? 'secondary' : 'outline', size: 'xs' }),
					'flex-1 justify-center'
				)}
				onclick={() => (scope = 'watch')}
			>
				Watch
			</button>
			<button
				type="button"
				data-slot="button"
				data-testid="export-scope-all"
				aria-pressed={scope === 'all'}
				class={cn(
					buttonVariants({ variant: scope === 'all' ? 'secondary' : 'outline', size: 'xs' }),
					'flex-1 justify-center'
				)}
				onclick={() => (scope = 'all')}
			>
				All
			</button>
		</ButtonGroup>

		<div
			data-testid="export-counts"
			class="h-5 font-mono text-xs leading-5 text-muted-foreground tabular-nums"
		>
			{scopedEventsCount} events · {scopedRegCount} regs
		</div>

		<div class="grid grid-cols-2 gap-1.5">
			<button
				type="button"
				data-testid="export-csv"
				disabled={scopedEventsCount === 0}
				class={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full justify-center')}
				onclick={() => handleDownload('csv')}
			>
				<Download class="size-3.5" />
				CSV
			</button>
			<button
				type="button"
				data-testid="export-json"
				disabled={!hasData && scopedEventsCount === 0}
				class={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'w-full justify-center')}
				onclick={() => handleDownload('json')}
			>
				<Download class="size-3.5" />
				JSON
			</button>
		</div>
	</PopoverContent>
</Popover>
