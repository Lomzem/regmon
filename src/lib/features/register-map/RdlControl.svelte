<script lang="ts">
	import FileCode from '@lucide/svelte/icons/file-code';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Upload from '@lucide/svelte/icons/upload';
	import X from '@lucide/svelte/icons/x';
	import { Button } from '$lib/components/ui/button';
	import { cn } from '$lib/utils';
	import type { RegisterMapModel } from './model.svelte';

	type Props = {
		readonly registerMap: RegisterMapModel;
	};

	let { registerMap }: Props = $props();
	let fileInput = $state<HTMLInputElement | null>(null);

	const isPending = $derived(registerMap.pendingFileName !== null);
	const isLoaded = $derived(!isPending && registerMap.fileName !== null);

	function openPicker(): void {
		fileInput?.click();
	}

	function handleFileChange(event: Event): void {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		void registerMap.loadFile(file);
		input.value = '';
	}

	function clearMap(): void {
		registerMap.clear();
		if (fileInput) fileInput.value = '';
	}
</script>

<div data-testid="rdl-control" class="flex h-8 w-52 shrink-0 items-center gap-1 overflow-hidden">
	<input
		bind:this={fileInput}
		class="sr-only"
		type="file"
		accept=".rdl,.txt"
		tabindex={-1}
		aria-hidden="true"
		onchange={handleFileChange}
	/>
	<Button
		variant="outline"
		size="sm"
		class={cn(
			'h-8 min-w-0 flex-1 contain-strict',
			isPending || isLoaded ? 'justify-start' : 'justify-center'
		)}
		disabled={isPending}
		title={registerMap.fileName ?? registerMap.pendingFileName ?? undefined}
		aria-label={registerMap.fileName ? `Replace RDL ${registerMap.fileName}` : 'Load RDL'}
		onclick={openPicker}
	>
		{#if registerMap.pendingFileName}
			<LoaderCircle class="shrink-0 animate-spin" />
			<span class="min-w-0 flex-1 truncate text-left font-mono" title={registerMap.pendingFileName}>
				{registerMap.pendingFileName}
			</span>
		{:else if registerMap.fileName}
			<FileCode class="shrink-0" />
			<span class="min-w-0 flex-1 truncate text-left font-mono" title={registerMap.fileName}>
				{registerMap.fileName}
			</span>
			<span class="shrink-0 text-muted-foreground">·</span>
			<span class="w-6 shrink-0 text-right font-mono text-muted-foreground tabular-nums">
				{registerMap.catalog.mappedCount}
			</span>
		{:else}
			<Upload class="shrink-0" />
			<span>Load RDL</span>
		{/if}
	</Button>
	<Button
		variant="ghost"
		size="icon-sm"
		class={isLoaded ? 'shrink-0' : 'pointer-events-none invisible shrink-0'}
		disabled={!isLoaded}
		tabindex={isLoaded ? 0 : -1}
		aria-hidden={!isLoaded}
		onclick={clearMap}
		aria-label="Clear RDL"
	>
		<X />
	</Button>
</div>
