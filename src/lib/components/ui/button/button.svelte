<script lang="ts" module>
	import { type VariantProps, tv } from 'tailwind-variants';

	export const buttonVariants = tv({
		base: "inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
		variants: {
			variant: {
				default: 'bg-primary text-primary-foreground hover:bg-primary/90',
				outline:
					'border-border bg-background text-foreground shadow-xs hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground',
				secondary:
					'bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
				ghost:
					'hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground',
				destructive:
					'border-destructive/30 bg-destructive/15 text-destructive hover:bg-destructive/25 focus-visible:border-destructive/50 focus-visible:ring-destructive/30',
				link: 'text-primary underline-offset-4 hover:underline'
			},
			size: {
				default: 'h-9 gap-2 px-3',
				xs: "h-6 gap-1 rounded-sm px-2 text-xs [&_svg:not([class*='size-'])]:size-3",
				sm: 'h-8 gap-1.5 rounded-md px-2.5 text-xs',
				lg: 'h-10 gap-2 px-4',
				icon: 'size-9',
				'icon-xs': "size-6 rounded-sm [&_svg:not([class*='size-'])]:size-3",
				'icon-sm': 'size-8 rounded-md',
				'icon-lg': 'size-10'
			}
		},
		defaultVariants: {
			variant: 'default',
			size: 'default'
		}
	});

	export type ButtonVariant = VariantProps<typeof buttonVariants>['variant'];
	export type ButtonSize = VariantProps<typeof buttonVariants>['size'];
</script>

<script lang="ts">
	import { Button as ButtonPrimitive } from '@ui-sdk/svelte/button';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	export type ButtonProps = ComponentProps<typeof ButtonPrimitive> & {
		variant?: ButtonVariant;
		size?: ButtonSize;
		class?: string;
	};

	let {
		class: className,
		variant = 'default',
		size = 'default',
		type = 'button',
		...restProps
	}: ButtonProps = $props();
</script>

<ButtonPrimitive
	data-slot="button"
	{type}
	class={cn(buttonVariants({ variant, size }), className)}
	{...restProps}
/>
