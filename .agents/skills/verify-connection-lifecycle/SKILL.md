---
name: verify-connection-lifecycle
description: Model-check and fuzz the device connection lifecycle. Use for any change to src/lib/features/device-session/session.svelte.ts, controls.ts, server-client.ts, serial.ts, serial-request.ts, ConnectionControl.svelte, or the ConnectionLifecycle type in types.ts.
---

# Verify the connection lifecycle

Two checks guard one promise: **the user can always get back to an editable Connect form with one click, and an idle session holds no attempt-owned stream, port, timer, or poll.** A register write in flight keeps its own deadline timer in idle; writes are outside the lifecycle.

- `formal/tla/ConnectionLifecycle.tla` is a TLA+ model of `DeviceSession`. TLC checks every order of the modeled user actions, device events, port-list results, and late async completions, for both transports. The coverage table lists what is modeled; the gaps list names what is not.
- `formal/bombadil/connection.spec.ts` is a Bombadil spec. It drives the real built app against a responsive OGP peer and a silent one, and checks what the user sees.

## Properties

| Property                      | Checked by     | Holds when                                                                                                                                                                                                                        | Harm if broken                                                                                                 |
| ----------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `TypeOK`                      | TLC            | Every variable stays in its domain; `connecting`/`live` carry no error, `degraded` always does.                                                                                                                                   | The UI renders a lifecycle kind or error pairing that `ConnectionLifecycle` rejects.                           |
| `StopAvailable`               | TLC            | A locked form always has an enabled Disconnect (Cancel/Disconnect button).                                                                                                                                                        | The user is stuck behind disabled Host/Slot with no way out but editing the URL.                               |
| `IdleReleasesResources`       | TLC            | In `idle` there is no open stream, serial connection, poll fiber, or poll timer.                                                                                                                                                  | A failed or cancelled attempt keeps hammering the device server or holds the port.                             |
| `LateCompletionsInert`        | TLC            | A stale completion (stream event, port open, poll, refresh, chooser, superseded port list) changes no lifecycle, form, loaded target, or resource, and commits no data.                                                           | An old target's bytes or error overwrite the current session, or an old port list ends a live Serial session.  |
| `LoadedMatchesForm`           | TLC            | Every data commit (`commitSrc`) comes from the target in the form at that moment, even when the loaded label does not change.                                                                                                     | The grid shows data from a target the user already edited away from.                                           |
| `Recoverable`                 | TLC (liveness) | From every locked state, the user's Disconnect leads to an editable idle state.                                                                                                                                                   | Recovery depends on the device eventually behaving.                                                            |
| `requiredControls`            | Bombadil       | The session status, the session button, and the current transport's target fields (Host and Slot, or Serial port) are on the page in every state.                                                                                 | A blank page or a failed mount passes every other property vacuously.                                          |
| `openingPhaseCompletes`       | Bombadil       | Within 30 s the scripted opening phase ends: the URL's silent target times out, Host is edited to the responsive peer, that connect goes live, and after Disconnect the page shows Idle, an enabled Connect, and editable fields. | A run never reaches the timeout, the edit, a live session, or a working stop, so it proves nothing about them. |
| `lockedTargetHasStopAction`   | Bombadil       | Disabled Host/Slot/Serial port/Settings Port means the session button reads Cancel or Disconnect and is enabled.                                                                                                                  | Same as `StopAvailable`, seen in the real DOM.                                                                 |
| `retryKeepsTargetEditable`    | Bombadil       | A visible Retry means every target field on the page is enabled.                                                                                                                                                                  | The user report: "after a timeout I can no longer edit the host/slot".                                         |
| `connectFailureUnlocksTarget` | Bombadil       | Cancel followed by an error status means the target is editable within 5 s.                                                                                                                                                       | A connect timeout leaves the form locked.                                                                      |

`Recoverable` assumes weak fairness on `Disconnect` only, meaning a user who keeps seeing an enabled Disconnect eventually clicks it. It assumes nothing about the device.

The lifecycle contract on `ConnectionLifecycle` in `types.ts` is what the model encodes. A failure before the first frame ends the attempt. After the first frame, a structured device error enters `degraded` and keeps recovery running (`StreamError`, `FinishSerialPoll(FALSE)`). Terminal transport loss is the exception and ends the attempt with an error (`StreamRejected` for SSE end-of-stream or any stream rejection, `PortLost` and `ListSettled` for Serial port loss). Register writes are outside the lifecycle: no transition aborts them, each has its own deadline (the server's `writeDeadlineMs` from `/api/health`, else `deviceWriteBoundMs` of the default timeout, plus transport slack), and a settled write applies locally only to the network target still loaded. The model does not include them.

## Run

`bun run ci:formal` runs everything: TLC on the fixed model, TLC on every broken variant (each must fail on its own property), `bun run build`, then Bombadil for 60 s against the built server. It needs `java` 11+ on `PATH`, or `JAVA_HOME` set to the JRE or JDK root (the directory that contains `bin/`). It downloads the SHA-256-pinned `tla2tools.jar` 1.8.0 into `.cache/formal/`. Bombadil runs from the exact-pinned `@antithesishq/bombadil` 0.9.0 devDependency (`bun.lock` holds its integrity hash) on linux-x64, linux-arm64, or darwin-arm64. Logs and the Bombadil trace land in `.cache/formal/out/`.

- `bun run ci:formal tlc` runs only TLC, in about 20 s. Use it on every edit of the model.
- `bun run ci:formal bombadil --time-limit 120` runs only Bombadil, for longer.
- `bun run ci:formal bombadil --app-dir <checkout> --no-build` runs the current spec against another checkout's existing `dist/` and `build/`.

Random Bombadil actions start only after the scripted opening phase (`openingStep` in the spec, tracked in `sessionStorage` under `regmon-bombadil-script`, a key the app never reads). The stop click records `stopping`; `done` is recorded only after the extractor sees the stopped page. The runner also fails a run in which either peer recorded zero TCP connections, even when Bombadil exits 0.

Read every TLC result with the `/statechart` skill: it turns a violation into its shortest path in plain words, and draws the state chart when the model passes. For a Bombadil violation, open the trace with the `bombadil browser inspect` command printed at the end of `.cache/formal/out/bombadil.log`.

## Real bug or modeling error

Map the counterexample back to code with the coverage table, step by step.

- **Real bug:** every step is a transition the code can make, in that order, and the end state is reachable in the app. Fix the code. Keep the property as it is.
- **Modeling error:** a step does something the mapped function does not do, or merges two steps the code separates with an `await`, a timer, or a fiber boundary. Fix the action so it says what the function does, rerun, and re-read the result.
- A Bombadil violation is a real bug unless the spec misread the DOM (a renamed `aria-label` or `data-testid`). Fix a DOM read in the spec's `extract`, never by loosening a property.
- A broken variant that stops failing means the model no longer reaches that fault. Treat it as a modeling error in the actions the variant touches.

## Update the model for an intended change

1. Find each changed function in the coverage table, and its action.
2. Edit that action in `formal/tla/ConnectionLifecycle.tla` so it does exactly what the new code does in one synchronous turn. A new `await`, timer, or fiber boundary splits it into two actions with a pending variable between them, plus a `Late…` action for the stale completion.
3. A new async completion gets a current action and a `Late…` action that sets `lastStep' = "late"`.
4. Update `ConnectionLifecycle.cfg` only when the product promise changes, and say so in the commit.
5. Run `bun run ci:formal tlc`. The fixed model must pass and every variant must still fail on its property.
6. Update the coverage table below. Move `Last synced commit` forward only after you confirm, function by function, that the model describes the code at the new commit.

## Coverage

Last synced commit: bf93335

All functions are in `src/lib/features/device-session/session.svelte.ts` unless noted.

| TLA+ action                            | Code                                                                                                                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Connect`                              | `connect` → `connectNetwork` / `connectSerial`                                                                                                                                               |
| `Retry`                                | `ConnectionControl.svelte` `handleSubmit` (Retry label) → `connect`. `LegacyRetry` is 3aeb14b `retryNetwork`, legacy variant only                                                            |
| `Disconnect`                           | Cancel/Disconnect button → `disconnect` → `endAttempt`. Shown when `controls.ts` `deriveConnectionControls` returns `locked: true`                                                           |
| `Refresh`                              | `refresh` (guard `controls.canRefresh`, so not while `refreshing`) → `refreshNetwork`; Serial: `triggerSerialPoll`, or `refreshQueued = true` while a poll fiber runs                        |
| `SetTarget`                            | `setHost`, `setPort`, `setSlot` → `abandonPendingRefresh`; `selectPort` (drops `pendingPortSelect`)                                                                                          |
| `SetMode`                              | `setMode` (generation bump, `abandonPendingRefresh`, and `refreshPorts` when the new mode is Serial)                                                                                         |
| `AddPort`                              | `addPort` up to `await choosePort`                                                                                                                                                           |
| `ChooserSettled`, `LateChooserSettled` | `addPort` after `choosePort` (guard `isCurrentIdle`): sets `pendingPortSelect` and calls `refreshPorts`, or records the error                                                                |
| `ListRequest`                          | `refreshPorts` up to `await listAuthorizedPorts` (`portListSeq` increment), from `initBrowser` and the `connect`/`disconnect` serial events                                                  |
| `ListSettled`, `LateListSettled`       | `refreshPorts` after the await (guard: generation and `portListSeq`) → `applyPortList` → `applyPendingPortSelect`, or `endAttempt` port-lost                                                 |
| `StreamSnapshot`                       | `startNetworkStream` `onEvent` → `handleStreamEvent` snapshot → `handleSnapshotEvent` → `markLive` (`sseEventCount` increment)                                                               |
| `StreamTick`                           | `handleStreamEvent` tick → `markLive` (`sseEventCount` increment, no data)                                                                                                                   |
| `StreamError`                          | `handleStreamEvent` error, or a snapshot whose data does not decode → `failRead`                                                                                                             |
| `StreamRejected`                       | `startNetworkStream` rejection handler (EOF, read failure, unparsable SSE block) → `endAttempt`, which aborts the still-owned controller                                                     |
| `RestartStream`                        | `setIntervalMs` / `setRawLogEnabled` → `restartNetworkStreamIfActive` → `startNetworkStream` (`streamGeneration` increment)                                                                  |
| `LateStreamEvent`                      | generation and `streamGeneration` guards in `startNetworkStream`                                                                                                                             |
| `PortReady`                            | `connectSerial` program `onReady` → `activateSerial` → `triggerSerialPoll`                                                                                                                   |
| `PortFailed`                           | `connectSerial` `catchAllCause` then `ensuring` → `cleanupSerialGeneration` → `endAttempt`                                                                                                   |
| `LatePortReady`                        | `connectSerial` `generation !== this.generation` → `Effect.interrupt`                                                                                                                        |
| `FinishSerialPoll`                     | `finishSerialPoll` → `failRead` / `markLive`, then `scheduleAfterSerialPoll` (runs a queued refresh poll, else clears `refreshing` and arms the timer)                                       |
| `PollTimer`                            | `scheduleSerialPoll` timer → `triggerSerialPoll`                                                                                                                                             |
| `PortLost`                             | `finishSerialPoll` on `port-lost` → `endAttempt`                                                                                                                                             |
| `LateSerialPoll`                       | `finishSerialPoll` generation guard                                                                                                                                                          |
| `RefreshSettled`                       | `refreshNetwork` handler of the owned request: releases `refreshAbort`/`refreshing`, then applies only if generation, `streamGeneration`, and `sseEventCount` are unchanged (`refreshValid`) |
| `LateRefreshSettled`                   | `refreshNetwork` handler of an aborted request (`abandonPendingRefresh` or `endAttempt`): the abort guard returns                                                                            |
| `EndAttempt`, `FailRead`, `MarkLive`   | `endAttempt`, `failRead`, `markLive`                                                                                                                                                         |

| TLA+ variable                                                                         | Code                                                                                                 |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `mode`                                                                                | `mode`                                                                                               |
| `formTarget`                                                                          | `host`/`port`/`slot` (network), `selectedPortIndex` (serial), abstracted to targets A and B          |
| `lifecycle`, `lastError`                                                              | `lifecycle.kind`; `lastError` is `idle.lastError` or `degraded.error` being set                      |
| `loadedTarget`                                                                        | `loadedTarget` and the frame it labels                                                               |
| `networkAbort`                                                                        | `networkAbort` of the current stream                                                                 |
| `connectionFiber`                                                                     | `connectionFiber` before `activateSerial` (`opening`), `activeSerial` after it (`open`)              |
| `poll`                                                                                | `pollTimer` (`timer`) or `pollFiber` (`fiber`)                                                       |
| `refreshAbort`                                                                        | `refreshAbort` with its target: ownership of the HTTP refresh request                                |
| `refreshValid`                                                                        | the refresh handler's permission to apply: generation, `streamGeneration`, `sseEventCount` unchanged |
| `refreshing`                                                                          | `refreshing`                                                                                         |
| `refreshQueued`                                                                       | `refreshQueued`                                                                                      |
| `addPortPending`                                                                      | `addPort` waiting on `choosePort`                                                                    |
| `pendingSelect`                                                                       | `pendingPortSelect` of the current generation                                                        |
| `listPending`                                                                         | the `refreshPorts` call whose sequence is `portListSeq` and whose generation is current              |
| `lateStreams`, `lateOpens`, `latePolls`, `lateRefreshes`, `lateAddPorts`, `lateLists` | completions whose generation, `streamGeneration`, `portListSeq`, or abort signal is stale            |
| `commitSrc`                                                                           | auxiliary: the target whose data a step commits to the frame, for `LoadedMatchesForm`                |
| `lastStep`                                                                            | auxiliary: marks stale completions for `LateCompletionsInert`                                        |

Bombadil covers the same functions end to end, plus `ConnectionControl.svelte`, `server-client.ts` `openDeviceStream`, and the device server's stream path (`http-server.ts`, `target-hub.ts`, `ogp.ts`) through `dist/server.js` with `--timeout 300`.

`Variant` in each `formal/tla/variants/*.cfg` names the fault it reintroduces: `legacy` (3aeb14b: an error while connecting keeps the stream and shows Retry over a locked form), `keepStreamOnConnectingError`, `noGenerationGuard`, `noRefreshAbandon`, `staleSameLabelRefresh` (an edit keeps a refresh whose target is already loaded, so the stale commit keeps the same label), `noPortListGuard` (a superseded or old-generation port list applies), `connectedStatusName`. `tools/ci-formal.ts` `TLC_RUNS` lists the property each must violate.

## Bounds, assumptions, and gaps

- Two targets (A, B) stand for every host/port/slot or serial port. One owned refresh, one chooser, and one current port list at a time; stale completions are tracked as per-target sets or one flag per kind, so several stale completions of one kind collapse into one. TLC explores 296,696 distinct states.
- Each action is one synchronous JS turn. Effect `catchAllCause` plus `ensuring` in `connectSerial` count as one turn because no async boundary separates them.
- In Serial mode `loadedTarget` stands for the port whose bytes are in the frame; the code keeps `loadedTarget = null` for Serial and labels nothing.
- `formTarget` stands for both the network form and the Serial selection. A port list in network mode changes the hidden Serial selection only, so `ListSettled` leaves `formTarget` alone there. `SetMode` keeps `formTarget`.
- A port list's contents are any subset of {A, B}, chosen when it settles. When the selected port is missing in idle, the model selects the other port if present; the code may also clear the selection (`selectedPortIndex = -1`).
- Not modeled, and so not checked by TLC:
  - register writes (`writeRegister`): they are outside the lifecycle, settle on their own or at their deadline (the server's advertised write bound, `deviceWriteBoundMs`: one window for the request body, then each of the up to 8 queued writes plus one is charged a connect, read-boundary, and write window; plus transport slack), and apply only to the loaded network target; `session.spec.ts` and `session-device-server.spec.ts` (queued writes against the real device server) own them, and `server.spec.ts` owns the advertised bound;
  - the Serial chooser and its port list inside `connectSerial` (`acquirePort` with no selected port); serial `Connect` always starts from a selected port;
  - a port list that changes the visible selection while a Serial port is still opening;
  - physical serial port closing after `endAttempt` (bounded teardown in `serial.ts`);
  - health probing, invalid-target connects, URL auto-connect, the device server's retry timing, `dispose`;
  - HTTP refresh `304 Not Modified` versus full data (both count as one commit), and `lastAppliedSeq` ordering between refresh, stream, and write results;
  - the Serial chooser in a real browser (Bombadil exercises the Serial toggle, but headless Chromium has no ports).
- Bombadil is random and bounded: a 60 s pass is evidence, not proof. The opening phase guarantees one timeout, one edit, one live connect, and one stop per run; everything after it is random. The responsive peer answers slot 1 only, so slot 2 against it is a "responsive but failing" device.
- `connectFailureUnlocksTarget` samples Cancel and checks only the next capture, so it does not separate a failure before the first frame from a later device error. `retryKeepsTargetEditable` and `lockedTargetHasStopAction` are the strong checks for the original bug.
