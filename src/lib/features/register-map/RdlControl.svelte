<script lang="ts">
	import FileCode from '@lucide/svelte/icons/file-code';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Upload from '@lucide/svelte/icons/upload';
	import X from '@lucide/svelte/icons/x';
	import { Button } from '$lib/components/ui/button';
	import type { RegisterMapModel } from './model.svelte';

	type Props = {
		readonly registerMap: RegisterMapModel;
	};

	let { registerMap }: Props = $props();
	let fileInput = $state<HTMLInputElement | null>(null);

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

<div
	data-testid="rdl-control"
	class="flex h-8 w-52 shrink-0 items-center justify-end gap-1 overflow-hidden"
>
	<input
		bind:this={fileInput}
		class="sr-only"
		type="file"
		accept=".rdl,.txt"
		tabindex={-1}
		aria-hidden="true"
		onchange={handleFileChange}
	/>
	{#if registerMap.pendingFileName}
		<Button variant="outline" size="sm" class="max-w-full min-w-0" disabled>
			<LoaderCircle class="shrink-0 animate-spin" />
			<span class="truncate font-mono">{registerMap.pendingFileName}</span>
		</Button>
	{:else if registerMap.fileName}
		<Button
			variant="outline"
			size="sm"
			class="min-w-0 flex-1 justify-start"
			onclick={openPicker}
			aria-label="Replace RDL"
		>
			<FileCode class="shrink-0" />
			<span class="min-w-0 flex-1 truncate font-mono">{registerMap.fileName}</span>
			<span class="shrink-0 text-muted-foreground">·</span>
			<span class="shrink-0 font-mono text-muted-foreground tabular-nums">
				{registerMap.catalog.mappedCount}
			</span>
		</Button>
		<Button
			variant="ghost"
			size="icon-sm"
			class="shrink-0"
			onclick={clearMap}
			aria-label="Clear RDL"
		>
			<X />
		</Button>
	{:else}
		<Button variant="outline" size="sm" class="shrink-0" onclick={openPicker}>
			<Upload />
			Load RDL
		</Button>
	{/if}
</div>
