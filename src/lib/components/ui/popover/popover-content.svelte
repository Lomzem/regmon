<script lang="ts">
	import { PopoverContent as PopoverContentPrimitive } from '@ui-sdk/svelte/popover';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type PopoverContentProps = ComponentProps<typeof PopoverContentPrimitive> & {
		class?: string;
	};

	let { class: className, sideOffset = 6, ...restProps }: PopoverContentProps = $props();
</script>

<PopoverContentPrimitive
	data-slot="popover-content"
	{sideOffset}
	class={cn(
		'z-50 rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-md outline-none',
		className
	)}
	{...restProps}
/>
