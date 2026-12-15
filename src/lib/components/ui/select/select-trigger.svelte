<script lang="ts">
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { SelectTrigger as SelectTriggerPrimitive } from '@ui-sdk/svelte/select';
	import type { ComponentProps, Snippet } from 'svelte';
	import { cn } from '$lib/utils.js';

	type SelectTriggerProps = Omit<ComponentProps<typeof SelectTriggerPrimitive>, 'children'> & {
		size?: 'sm' | 'default';
		class?: string;
		children?: Snippet;
	};

	let {
		class: className,
		size = 'default',
		children: content,
		...restProps
	}: SelectTriggerProps = $props();
</script>

<SelectTriggerPrimitive
	data-slot="select-trigger"
	data-size={size}
	class={cn(
		"flex w-fit items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-sm whitespace-nowrap text-foreground shadow-xs transition-colors outline-none select-none hover:bg-muted/60 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-muted-foreground data-disabled:cursor-not-allowed data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
		size === 'sm' ? 'h-8 px-2.5 text-xs' : 'h-9',
		className
	)}
	{...restProps}
>
	{#snippet children()}
		<span class="min-w-0 truncate">{@render content?.()}</span>
		<ChevronDown class="size-4 shrink-0 text-muted-foreground" />
	{/snippet}
</SelectTriggerPrimitive>
