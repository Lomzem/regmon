<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import { DialogClose, DialogContent as DialogContentPrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps, Snippet } from 'svelte';
	import { buttonVariants } from '$lib/components/ui/button/index.js';
	import { cn } from '$lib/utils.js';
	import DialogOverlay from './dialog-overlay.svelte';

	type DialogContentProps = Omit<ComponentProps<typeof DialogContentPrimitive>, 'children'> & {
		showCloseButton?: boolean;
		class?: string;
		children?: Snippet;
	};

	let {
		class: className,
		showCloseButton = true,
		children: content,
		...restProps
	}: DialogContentProps = $props();
</script>

<DialogOverlay />
<DialogContentPrimitive
	data-slot="dialog-content"
	class={cn(
		'fixed inset-0 z-50 m-auto grid h-fit max-h-dialog w-11/12 max-w-lg gap-4 overflow-y-auto rounded-lg border border-border bg-card p-6 text-sm text-card-foreground shadow-lg outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
		className
	)}
	{...restProps}
>
	{#snippet children()}
		{@render content?.()}
		{#if showCloseButton}
			<DialogClose
				aria-label="Close dialog"
				class={cn(
					buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
					'absolute top-4 right-4 text-muted-foreground hover:text-foreground'
				)}
			>
				<X />
			</DialogClose>
		{/if}
	{/snippet}
</DialogContentPrimitive>
