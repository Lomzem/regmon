<script lang="ts" module>
	import { tv, type VariantProps } from 'tailwind-variants';

	export const tabsListVariants = tv({
		base: 'group/tabs-list inline-flex w-fit items-center text-muted-foreground',
		variants: {
			variant: {
				default: 'h-9 gap-1 rounded-md bg-muted p-1',
				line: 'w-full gap-1 border-b border-border bg-transparent p-0'
			}
		},
		defaultVariants: {
			variant: 'default'
		}
	});

	export type TabsListVariant = VariantProps<typeof tabsListVariants>['variant'];
</script>

<script lang="ts">
	import { TabsList as TabsListPrimitive } from '@ui-sdk/svelte/tabs';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type TabsListProps = ComponentProps<typeof TabsListPrimitive> & {
		variant?: TabsListVariant;
		class?: string;
	};

	let { class: className, variant = 'default', ...restProps }: TabsListProps = $props();
</script>

<TabsListPrimitive
	data-slot="tabs-list"
	data-variant={variant}
	class={cn(tabsListVariants({ variant }), className)}
	{...restProps}
/>
