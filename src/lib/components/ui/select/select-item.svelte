<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import {
		SelectItem as SelectItemPrimitive,
		SelectItemIndicator,
		SelectItemText
	} from '@ui-sdk/svelte/select';
	import type { ComponentProps, Snippet } from 'svelte';
	import { cn } from '$lib/utils.js';

	type SelectItemProps = Omit<ComponentProps<typeof SelectItemPrimitive>, 'children' | 'label'> & {
		value: string;
		label?: string;
		class?: string;
		children?: Snippet;
	};

	let {
		class: className,
		value,
		label,
		children: content,
		...restProps
	}: SelectItemProps = $props();
</script>

<SelectItemPrimitive
	data-slot="select-item"
	{value}
	{label}
	class={cn(
		'relative flex w-full cursor-default items-center justify-between gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-accent data-highlighted:text-accent-foreground',
		className
	)}
	{...restProps}
>
	{#snippet children()}
		<SelectItemText class="truncate">
			{#snippet children()}
				{#if content}
					{@render content()}
				{:else}
					{label ?? value}
				{/if}
			{/snippet}
		</SelectItemText>
		<SelectItemIndicator
			class="pointer-events-none absolute right-2 flex size-4 items-center justify-center text-primary"
		>
			<Check class="size-3.5" />
		</SelectItemIndicator>
	{/snippet}
</SelectItemPrimitive>
