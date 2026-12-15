<script lang="ts">
	import { Tabs as TabsPrimitive } from '@ui-sdk/svelte/tabs';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type TabsProps = ComponentProps<typeof TabsPrimitive> & {
		class?: string;
	};

	let { class: className, value = $bindable(), ...restProps }: TabsProps = $props();
</script>

<TabsPrimitive
	bind:value
	data-slot="tabs"
	class={cn('group/tabs flex gap-3 data-horizontal:flex-col', className)}
	{...restProps}
/>
