---
name: verify-connection-lifecycle
description: Model-check and fuzz the device connection lifecycle. Use for any change to src/lib/features/device-session/session.svelte.ts, controls.ts, server-client.ts, serial.ts, serial-request.ts, ConnectionControl.svelte, or the ConnectionLifecycle type in types.ts.
---

# Verify the connection lifecycle

Two checks guard one promise: **the user can always get back to an editable Connect form with one click, and an idle session holds no stream, port, timer, or poll.**

- `formal/tla/ConnectionLifecycle.tla` is a TLA+ model of `DeviceSession`. TLC checks every order of user actions, device events, and late async completions, for both transports.
- `formal/bombadil/connection.spec.ts` is a Bombadil spec. It drives the real built app against a responsive OGP peer and a silent one, and checks what the user sees.

## Properties

| Property                      | Checked by     | Holds when                                                                                                | Harm if broken                                                                       |
| ----------------------------- | -------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `TypeOK`                      | TLC            | Every variable stays in its domain; `connecting`/`live` carry no error, `degraded` always does.           | The UI renders a lifecycle kind or error pairing that `ConnectionLifecycle` rejects. |
| `StopAvailable`               | TLC            | A locked form always has an enabled Disconnect (Cancel/Disconnect button).                                | The user is stuck behind disabled Host/Slot with no way out but editing the URL.     |
| `IdleReleasesResources`       | TLC            | In `idle` there is no open stream, serial connection, poll fiber, or poll timer.                          | A failed or cancelled attempt keeps hammering the device server or holds the port.   |
| `LateCompletionsInert`        | TLC            | A completion from an older generation (stream event, port open, poll, refresh, add-port) changes nothing. | An old target's bytes or error overwrite the current session.                        |
| `LoadedMatchesForm`           | TLC            | New frame data always belongs to the target in the form at that moment.                                   | The grid shows data from a target the user already edited away from.                 |
| `Recoverable`                 | TLC (liveness) | From every locked state, the user's Disconnect leads to an editable idle state.                           | Recovery depends on the device eventually behaving.                                  |
| `lockedTargetHasStopAction`   | Bombadil       | Disabled Host/Slot/Serial port means the session button reads Cancel or Disconnect and is enabled.        | Same as `StopAvailable`, seen in the real DOM.                                       |
| `retryKeepsTargetEditable`    | Bombadil       | A visible Retry means the target fields are enabled.                                                      | The user report: "after a timeout I can no longer edit the host/slot".               |
| `connectFailureUnlocksTarget` | Bombadil       | Cancel followed by an error status means the target is editable within 5 s.                               | A connect timeout leaves the form locked.                                            |

`Recoverable` assumes weak fairness on `Disconnect` only, meaning a user who keeps seeing an enabled Disconnect eventually clicks it. It assumes nothing about the device.

## Run

`bun run ci:formal` runs everything: TLC on the fixed model, TLC on every broken variant (each must fail on its own property), `bun run build`, then Bombadil for 60 s against the built server. It needs `java` on `PATH` or `JAVA_HOME`, and x86_64 Linux. It downloads SHA-256-pinned `tla2tools.jar` 1.8.0 and `bombadil` 0.9.0 into `.cache/formal/`. Logs and the Bombadil trace land in `.cache/formal/out/`.

- `bun run ci:formal tlc` runs only TLC, in about 7 s. Use it on every edit of the model.
- `bun run ci:formal bombadil --time-limit 120` runs only Bombadil, for longer.
- `bun run ci:formal bombadil --app-dir <checkout> --no-build` runs the current spec against another checkout's existing `dist/` and `build/`.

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

Last synced commit: 2d04285

All functions are in `src/lib/features/device-session/session.svelte.ts` unless noted.

| TLA+ action                                       | Code                                                                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `Connect`                                         | `connect` → `connectNetwork` / `connectSerial`                                                                                     |
| `Retry`                                           | `ConnectionControl.svelte` `handleSubmit` (Retry label) → `connect`. `LegacyRetry` is 3aeb14b `retryNetwork`, legacy variant only  |
| `Disconnect`                                      | Cancel/Disconnect button → `disconnect` → `endAttempt`. Shown when `controls.ts` `deriveConnectionControls` returns `locked: true` |
| `Refresh`                                         | `refresh` (guard `controls.canRefresh`) → `refreshNetwork`, or the serial branch → `triggerSerialPoll`                             |
| `SetTarget`                                       | `setHost`, `setPort`, `setSlot` → `abandonPendingRefresh`                                                                          |
| `SetMode`                                         | `setMode`                                                                                                                          |
| `AddPort`, `AddPortSettled`, `LateAddPortSettled` | `addPort` before and after `await choosePort`, guard `isCurrentIdle`                                                               |
| `StreamSnapshot`                                  | `startNetworkStream` `onEvent` → `handleStreamEvent` snapshot/tick → `handleSnapshotEvent` → `markLive`                            |
| `StreamError`                                     | `handleStreamEvent` error, or undecodable snapshot → `failRead`                                                                    |
| `StreamRejected`                                  | `startNetworkStream` rejection handler → `endAttempt`                                                                              |
| `RestartStream`                                   | `setIntervalMs` / `setRawLogEnabled` → `restartNetworkStreamIfActive` → `startNetworkStream`                                       |
| `LateStreamEvent`                                 | generation and `streamGeneration` guards in `startNetworkStream`                                                                   |
| `PortReady`                                       | `connectSerial` program `onReady` → `activateSerial` → `triggerSerialPoll`                                                         |
| `PortFailed`                                      | `connectSerial` `catchAllCause` then `ensuring` → `cleanupSerialGeneration` → `endAttempt`                                         |
| `LatePortReady`                                   | `connectSerial` `generation !== this.generation` → `Effect.interrupt`                                                              |
| `FinishSerialPoll`                                | `finishSerialPoll` → `failRead` / `markLive`, then `scheduleAfterSerialPoll`                                                       |
| `PollTimer`                                       | `scheduleSerialPoll` timer → `triggerSerialPoll`                                                                                   |
| `PortLost`                                        | `applyPortList`, and `finishSerialPoll` on `port-lost` → `endAttempt`                                                              |
| `LateSerialPoll`                                  | `finishSerialPoll` generation guard                                                                                                |
| `RefreshSettled`, `LateRefreshSettled`            | `refreshNetwork` success and failure handlers, guarded by generation, `streamGeneration`, `sseEventCount`, abort                   |
| `EndAttempt`, `FailRead`, `MarkLive`              | `endAttempt`, `failRead`, `markLive`                                                                                               |

| TLA+ variable                                                            | Code                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `mode`                                                                   | `mode`                                                                                      |
| `formTarget`                                                             | `host`/`port`/`slot` (network), `selectedPortIndex` (serial), abstracted to targets A and B |
| `lifecycle`, `lastError`                                                 | `lifecycle.kind`; `lastError` is `idle.lastError` or `degraded.error` being set             |
| `loadedTarget`                                                           | `loadedTarget` and the frame it labels                                                      |
| `networkAbort`                                                           | `networkAbort` of the current stream                                                        |
| `connectionFiber`                                                        | `connectionFiber` before `activateSerial` (`opening`), `activeSerial` after it (`open`)     |
| `poll`                                                                   | `pollTimer` (`timer`) or `pollFiber` (`fiber`)                                              |
| `refreshAbort`                                                           | `refreshAbort` with its target                                                              |
| `addPortPending`                                                         | `addPort` waiting on `choosePort`                                                           |
| `lateStreams`, `lateOpens`, `latePolls`, `lateRefreshes`, `lateAddPorts` | completions whose generation, `streamGeneration`, `sseEventCount`, or abort signal is stale |
| `lastStep`                                                               | auxiliary: marks late steps for `LateCompletionsInert`                                      |

Bombadil covers the same functions end to end, plus `ConnectionControl.svelte`, `server-client.ts` `openDeviceStream`, and the device server's stream path (`http-server.ts`, `target-hub.ts`, `ogp.ts`) through `dist/server.js` with `--timeout 300`.

`Variant` in each `formal/tla/variants/*.cfg` names the fault it reintroduces: `legacy` (3aeb14b: an error while connecting keeps the stream and shows Retry over a locked form), `keepStreamOnConnectingError`, `noGenerationGuard`, `noRefreshAbandon`, `connectedStatusName`. `tools/ci-formal.ts` `TLC_RUNS` lists the property each must violate.

## Bounds, assumptions, and gaps

- Two targets (A, B) stand for every host/port/slot or serial port. One pending refresh and one add-port at a time; late completions are tracked as sets per target. TLC explores 34,748 distinct states.
- Each action is one synchronous JS turn. Effect `catchAllCause` plus `ensuring` in `connectSerial` count as one turn because no async boundary separates them.
- Not covered: physical serial port closing after `endAttempt` (bounded teardown in `serial.ts`), register writes beyond their generation guard, health probing, invalid-target connects, URL auto-connect, the device server's retry timing, and the Serial chooser in a real browser (Bombadil exercises the Serial toggle, but headless Chromium has no ports).
- Bombadil is random and bounded: a 60 s pass is evidence, not proof. The responsive peer answers slot 1 only, so slot 2 against it is a "responsive but failing" device.
