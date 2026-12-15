<script lang="ts">
	import { TabsTab as TabsTabPrimitive } from '@ui-sdk/svelte/tabs';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type TabsTriggerProps = ComponentProps<typeof TabsTabPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: TabsTriggerProps = $props();
</script>

<TabsTabPrimitive
	data-slot="tabs-trigger"
	class={cn(
		"relative inline-flex items-center justify-center gap-2 rounded-sm px-3 py-2 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none group-data-[variant=default]/tabs-list:h-7 group-data-[variant=default]/tabs-list:py-1 group-data-[variant=line]/tabs-list:-mb-px group-data-[variant=line]/tabs-list:rounded-none group-data-[variant=line]/tabs-list:border-b-2 group-data-[variant=line]/tabs-list:border-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 data-disabled:pointer-events-none data-disabled:opacity-50 data-selected:text-foreground group-data-[variant=default]/tabs-list:data-selected:bg-background group-data-[variant=default]/tabs-list:data-selected:shadow-xs group-data-[variant=line]/tabs-list:data-selected:border-primary [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
		className
	)}
	{...restProps}
/>
