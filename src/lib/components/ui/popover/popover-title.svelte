<script lang="ts">
	import { PopoverTitle as PopoverTitlePrimitive } from '@ui-sdk/svelte/popover';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type PopoverTitleProps = ComponentProps<typeof PopoverTitlePrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: PopoverTitleProps = $props();
</script>

<PopoverTitlePrimitive
	data-slot="popover-title"
	class={cn('text-xs font-semibold text-foreground', className)}
	{...restProps}
/>
