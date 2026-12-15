<script lang="ts">
	import Search from '@lucide/svelte/icons/search';
	import { CommandInput as CommandInputPrimitive } from '@ui-sdk/svelte/command';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type CommandInputProps = ComponentProps<typeof CommandInputPrimitive> & {
		class?: string;
	};

	let {
		class: className,
		'aria-label': ariaLabel = 'Search commands',
		...restProps
	}: CommandInputProps = $props();
</script>

<div
	data-slot="command-input-wrapper"
	class="flex items-center gap-2 border-b border-border px-3 py-2"
>
	<Search class="size-4 shrink-0 text-muted-foreground" />
	<CommandInputPrimitive
		data-slot="command-input"
		aria-label={ariaLabel}
		class={cn(
			'h-7 w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
			className
		)}
		{...restProps}
	/>
</div>
