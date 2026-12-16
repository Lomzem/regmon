<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import { buttonVariants } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { cn } from '$lib/utils';
	import {
		BRIDGE_HOST_PLACEHOLDER,
		BRIDGE_SLOT_PLACEHOLDER,
		BUN_INSTALL_COMMAND,
		DEFAULT_BRIDGE_WS_URL,
		buildBridgeCommand,
		buildBridgeCommandPreview,
		normalizeBridgeWsUrl,
		validateBridgeHost,
		validateBridgeSlot
	} from './bridge-command';
	import type { DeviceSession } from './session.svelte';

	type CopyState = 'idle' | 'copied' | 'failed';

	let {
		session,
		pageBaseHref
	}: {
		session: DeviceSession;
		pageBaseHref?: string;
	} = $props();

	let cmdCopyState = $state<CopyState>('idle');
	let bunCopyState = $state<CopyState>('idle');
	let cmdTimer: ReturnType<typeof setTimeout> | undefined;
	let bunTimer: ReturnType<typeof setTimeout> | undefined;

	$effect(() => {
		return () => {
			if (cmdTimer !== undefined) clearTimeout(cmdTimer);
			if (bunTimer !== undefined) clearTimeout(bunTimer);
		};
	});

	let visible = $derived(
		session.mode === 'bridge' && (session.setupOpen || session.status.kind !== 'live')
	);
	let resolvedBaseHref = $derived(
		pageBaseHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1/')
	);
	let validHost = $derived(validateBridgeHost(session.bridgeHost));
	let validSlot = $derived(validateBridgeSlot(session.bridgeSlot));
	let hostInvalid = $derived(session.bridgeHost.trim().length > 0 && validHost === null);
	let slotInvalid = $derived(session.bridgeSlot.trim().length > 0 && validSlot === null);
	let wsUrlValid = $derived(normalizeBridgeWsUrl(session.bridgeWsUrl) !== null);
	let command = $derived(
		buildBridgeCommand(session.bridgeHost, session.bridgeSlot, resolvedBaseHref)
	);
	let displayCommand = $derived(
		buildBridgeCommandPreview(session.bridgeHost, session.bridgeSlot, resolvedBaseHref)
	);

	function copyLabel(state: CopyState): string {
		if (state === 'copied') return 'Copied';
		if (state === 'failed') return 'Copy failed';
		return 'Copy';
	}

	function resetCmdCopy(): void {
		if (cmdTimer !== undefined) clearTimeout(cmdTimer);
		cmdTimer = undefined;
		cmdCopyState = 'idle';
	}

	function copyText(text: string, onResult: (next: CopyState) => void): void {
		if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
			onResult('failed');
			return;
		}
		void navigator.clipboard.writeText(text).then(
			() => onResult('copied'),
			() => onResult('failed')
		);
	}

	function copyCommand(): void {
		if (command === null) return;
		copyText(command, (next) => {
			cmdCopyState = next;
			if (cmdTimer !== undefined) clearTimeout(cmdTimer);
			cmdTimer = setTimeout(() => {
				cmdTimer = undefined;
				cmdCopyState = 'idle';
			}, 2000);
		});
	}

	function copyBunCommand(): void {
		copyText(BUN_INSTALL_COMMAND, (next) => {
			bunCopyState = next;
			if (bunTimer !== undefined) clearTimeout(bunTimer);
			bunTimer = setTimeout(() => {
				bunTimer = undefined;
				bunCopyState = 'idle';
			}, 2000);
		});
	}

	function handleHostInput(event: Event): void {
		const target = event.currentTarget as HTMLInputElement;
		session.setBridgeHost(target.value);
		resetCmdCopy();
	}

	function handleSlotInput(event: Event): void {
		const target = event.currentTarget as HTMLInputElement;
		session.setBridgeSlot(target.value);
		resetCmdCopy();
	}

	function handleWsUrlInput(event: Event): void {
		const target = event.currentTarget as HTMLInputElement;
		session.setBridgeWsUrl(target.value);
	}

	function handleCommitKey(event: KeyboardEvent): void {
		if (event.key === 'Enter') session.commitBridgeConfig();
	}
</script>

{#if visible}
	<div class="border-b border-border bg-card/80 px-4 py-2.5" data-testid="bridge-setup">
		<div class="flex flex-wrap items-center gap-2">
			<label for="bridge-host" class="text-xs font-medium text-muted-foreground">Host</label>
			<div class="w-40">
				<Input
					id="bridge-host"
					type="text"
					class="h-8 font-mono text-xs"
					placeholder={BRIDGE_HOST_PLACEHOLDER}
					aria-invalid={hostInvalid}
					value={session.bridgeHost}
					oninput={handleHostInput}
					onblur={() => session.commitBridgeConfig()}
					onkeydown={handleCommitKey}
				/>
			</div>

			<label for="bridge-slot" class="text-xs font-medium text-muted-foreground">Slot</label>
			<div class="w-20">
				<Input
					id="bridge-slot"
					type="text"
					inputmode="numeric"
					class="h-8 font-mono text-xs tabular-nums"
					placeholder={BRIDGE_SLOT_PLACEHOLDER}
					aria-invalid={slotInvalid}
					value={session.bridgeSlot}
					oninput={handleSlotInput}
					onblur={() => session.commitBridgeConfig()}
					onkeydown={handleCommitKey}
				/>
			</div>

			<code
				data-testid="bridge-command"
				class="min-w-0 flex-1 overflow-x-auto rounded-md border border-border bg-muted/60 px-2.5 py-1.5 font-mono text-xs whitespace-nowrap text-foreground"
			>
				{displayCommand}
			</code>

			<button
				type="button"
				data-testid="copy-bridge-command"
				class={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
				disabled={command === null}
				onclick={copyCommand}
			>
				{#if cmdCopyState === 'copied'}
					<Check />
				{:else}
					<Copy />
				{/if}
				{copyLabel(cmdCopyState)}
			</button>

			<details class="text-xs text-muted-foreground">
				<summary class="cursor-pointer font-medium text-foreground select-none">Bun</summary>
				<div class="mt-2 flex items-center gap-2">
					<code
						class="rounded-md border border-border bg-muted/60 px-2 py-1 font-mono text-xs text-foreground"
					>
						{BUN_INSTALL_COMMAND}
					</code>
					<button
						type="button"
						class={cn(buttonVariants({ variant: 'outline', size: 'xs' }))}
						onclick={copyBunCommand}
					>
						{#if bunCopyState === 'copied'}
							<Check />
						{:else}
							<Copy />
						{/if}
						{copyLabel(bunCopyState)}
					</button>
				</div>
			</details>

			<details class="text-xs text-muted-foreground">
				<summary class="cursor-pointer font-medium text-foreground select-none">Advanced</summary>
				<div class="mt-2 flex items-center gap-2">
					<label for="bridge-ws-url" class="text-xs font-medium text-muted-foreground">
						Local bridge
					</label>
					<div class="w-56">
						<Input
							id="bridge-ws-url"
							type="url"
							class="h-8 font-mono text-xs"
							placeholder={DEFAULT_BRIDGE_WS_URL}
							aria-invalid={!wsUrlValid}
							value={session.bridgeWsUrl}
							oninput={handleWsUrlInput}
							onblur={() => session.commitBridgeConfig()}
							onkeydown={handleCommitKey}
						/>
					</div>
				</div>
			</details>
		</div>
	</div>
{/if}
