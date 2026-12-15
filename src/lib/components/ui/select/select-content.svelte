<script lang="ts">
	import { SelectContent as SelectContentPrimitive } from '@ui-sdk/svelte/select';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type SelectContentProps = ComponentProps<typeof SelectContentPrimitive> & {
		class?: string;
	};

	let { class: className, sideOffset = 4, ...restProps }: SelectContentProps = $props();
</script>

<SelectContentPrimitive
	data-slot="select-content"
	{sideOffset}
	class={cn(
		'z-50 max-h-72 min-w-anchor overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
		className
	)}
	{...restProps}
/>
