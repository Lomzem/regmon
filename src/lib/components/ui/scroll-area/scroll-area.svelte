<script lang="ts">
	import {
		ScrollArea as ScrollAreaPrimitive,
		ScrollAreaContent,
		ScrollAreaCorner,
		ScrollAreaViewport
	} from '@ui-sdk/svelte/scroll-area';
	import type { ComponentProps, Snippet } from 'svelte';
	import { cn } from '$lib/utils.js';
	import Scrollbar from './scroll-area-scrollbar.svelte';

	type ScrollAreaProps = Omit<ComponentProps<typeof ScrollAreaPrimitive>, 'children'> & {
		orientation?: 'vertical' | 'horizontal' | 'both';
		scrollbarXClasses?: string;
		scrollbarYClasses?: string;
		viewportClass?: string;
		class?: string;
		children?: Snippet;
	};

	let {
		class: className,
		orientation = 'vertical',
		scrollbarXClasses = '',
		scrollbarYClasses = '',
		viewportClass = '',
		children: content,
		...restProps
	}: ScrollAreaProps = $props();
</script>

<ScrollAreaPrimitive
	data-slot="scroll-area"
	class={cn('relative overflow-hidden', className)}
	{...restProps}
>
	{#snippet children()}
		<ScrollAreaViewport
			data-slot="scroll-area-viewport"
			class={cn(
				'size-full rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
				viewportClass
			)}
		>
			<ScrollAreaContent data-slot="scroll-area-content">
				{@render content?.()}
			</ScrollAreaContent>
		</ScrollAreaViewport>
		{#if orientation === 'vertical' || orientation === 'both'}
			<Scrollbar orientation="vertical" class={scrollbarYClasses} />
		{/if}
		{#if orientation === 'horizontal' || orientation === 'both'}
			<Scrollbar orientation="horizontal" class={scrollbarXClasses} />
		{/if}
		<ScrollAreaCorner />
	{/snippet}
</ScrollAreaPrimitive>
