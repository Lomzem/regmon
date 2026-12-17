<script lang="ts">
	import { PopoverTrigger as PopoverTriggerPrimitive } from '@ui-sdk/svelte/popover';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type PopoverTriggerProps = ComponentProps<typeof PopoverTriggerPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: PopoverTriggerProps = $props();
</script>

<PopoverTriggerPrimitive data-slot="popover-trigger" class={cn(className)} {...restProps} />
