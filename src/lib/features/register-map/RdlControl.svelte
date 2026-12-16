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

<div class="inline-flex items-center gap-1">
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
		<Button variant="outline" size="sm" disabled>
			<LoaderCircle class="animate-spin" />
			<span class="max-w-36 truncate font-mono">{registerMap.pendingFileName}</span>
		</Button>
	{:else if registerMap.fileName}
		<Button variant="outline" size="sm" onclick={openPicker} aria-label="Replace RDL">
			<FileCode />
			<span class="max-w-36 truncate font-mono">{registerMap.fileName}</span>
			<span class="text-muted-foreground">·</span>
			<span class="font-mono text-muted-foreground tabular-nums">
				{registerMap.catalog.mappedCount}
			</span>
		</Button>
		<Button variant="ghost" size="icon-sm" onclick={clearMap} aria-label="Clear RDL">
			<X />
		</Button>
	{:else}
		<Button variant="outline" size="sm" onclick={openPicker}>
			<Upload />
			Load RDL
		</Button>
	{/if}
</div>
