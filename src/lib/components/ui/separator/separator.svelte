<script lang="ts">
	import { Separator as SeparatorPrimitive } from '@ui-sdk/svelte/separator';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type SeparatorProps = ComponentProps<typeof SeparatorPrimitive> & {
		class?: string;
	};

	let {
		class: className,
		orientation = 'horizontal',
		decorative = true,
		...restProps
	}: SeparatorProps = $props();
</script>

<SeparatorPrimitive
	data-slot="separator"
	{orientation}
	{decorative}
	class={cn(
		'shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:h-full data-vertical:w-px',
		className
	)}
	{...restProps}
/>
