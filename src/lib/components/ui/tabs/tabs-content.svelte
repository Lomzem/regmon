<script lang="ts">
	import { TabsPanel as TabsPanelPrimitive } from '@ui-sdk/svelte/tabs';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type TabsContentProps = ComponentProps<typeof TabsPanelPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: TabsContentProps = $props();
</script>

<TabsPanelPrimitive
	data-slot="tabs-content"
	class={cn('flex-1 text-sm outline-none', className)}
	{...restProps}
/>
