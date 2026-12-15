<script lang="ts">
	import { PopoverContent as PopoverContentPrimitive } from '@ui-sdk/svelte/popover';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type PopoverContentProps = ComponentProps<typeof PopoverContentPrimitive> & {
		class?: string;
	};

	let {
		class: className,
		align = 'center',
		sideOffset = 4,
		...restProps
	}: PopoverContentProps = $props();
</script>

<PopoverContentPrimitive
	data-slot="popover-content"
	{align}
	{sideOffset}
	class={cn(
		'z-50 w-72 rounded-md border border-border bg-popover p-4 text-popover-foreground shadow-md outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
		className
	)}
	{...restProps}
/>
