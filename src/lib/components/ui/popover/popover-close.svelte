<script lang="ts">
	import { PopoverClose as PopoverClosePrimitive } from '@ui-sdk/svelte/popover';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type PopoverCloseProps = ComponentProps<typeof PopoverClosePrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: PopoverCloseProps = $props();
</script>

<PopoverClosePrimitive data-slot="popover-close" class={cn(className)} {...restProps} />
