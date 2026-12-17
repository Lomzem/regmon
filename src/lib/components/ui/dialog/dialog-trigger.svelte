<script lang="ts">
	import { DialogTrigger as DialogTriggerPrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type DialogTriggerProps = ComponentProps<typeof DialogTriggerPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: DialogTriggerProps = $props();
</script>

<DialogTriggerPrimitive data-slot="dialog-trigger" class={cn(className)} {...restProps} />
