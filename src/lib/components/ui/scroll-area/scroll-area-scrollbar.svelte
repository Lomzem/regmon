<script lang="ts">
	import {
		ScrollAreaScrollbar as ScrollAreaScrollbarPrimitive,
		ScrollAreaThumb
	} from '@ui-sdk/svelte/scroll-area';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type ScrollbarProps = ComponentProps<typeof ScrollAreaScrollbarPrimitive> & {
		class?: string;
	};

	let { class: className, orientation = 'vertical', ...restProps }: ScrollbarProps = $props();
</script>

<ScrollAreaScrollbarPrimitive
	data-slot="scroll-area-scrollbar"
	{orientation}
	class={cn(
		'invisible flex touch-none p-0.5 transition-opacity select-none data-visible:visible',
		orientation === 'vertical' && 'w-2.5 flex-col',
		orientation === 'horizontal' && 'h-2.5 flex-row',
		className
	)}
	{...restProps}
>
	<ScrollAreaThumb
		data-slot="scroll-area-thumb"
		class="relative flex-1 rounded-full bg-border transition-colors hover:bg-muted-foreground/60"
	/>
</ScrollAreaScrollbarPrimitive>
