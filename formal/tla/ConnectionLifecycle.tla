---- MODULE ConnectionLifecycle ----
EXTENDS Naturals

CONSTANT Variant

Variants == {"fixed", "legacy", "keepStreamOnConnectingError", "noGenerationGuard", "noRefreshAbandon", "connectedStatusName"}
Modes == {"network", "serial"}
Targets == {"A", "B"}
Kinds == {"idle", "connecting", "live", "degraded"}

VARIABLES
    mode,
    formTarget,
    lifecycle,
    lastError,
    loadedTarget,
    networkAbort,
    connectionFiber,
    poll,
    refreshAbort,
    addPortPending,
    lateStreams,
    lateOpens,
    latePolls,
    lateRefreshes,
    lateAddPorts,
    lastStep

core == <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll, refreshAbort, addPortPending>>
late == <<lateStreams, lateOpens, latePolls, lateRefreshes, lateAddPorts>>
vars == <<core, late, lastStep>>

Other(t) == IF t = "A" THEN "B" ELSE "A"
OtherMode == IF mode = "network" THEN "serial" ELSE "network"
Unguarded == Variant = "noGenerationGuard"
KeepsRefreshOnEdit == Variant \in {"legacy", "noRefreshAbandon"}
EndsOnConnectingError == Variant \notin {"legacy", "keepStreamOnConnectingError"}
LiveKind == IF Variant = "connectedStatusName" THEN "connected" ELSE "live"

Locked == lifecycle \in {"connecting", "live", "degraded"}
StopShown == IF Variant = "legacy" THEN lifecycle \in {"connecting", "live"} ELSE Locked
ResourceActive == networkAbort = "open" \/ connectionFiber # "none" \/ poll # "none"
EditableIdle == lifecycle = "idle" /\ ~ResourceActive

RefreshInvalidated == lateRefreshes \cup (IF refreshAbort = "none" THEN {} ELSE {refreshAbort})
DropRefresh ==
    /\ refreshAbort' = "none"
    /\ lateRefreshes' = RefreshInvalidated

EndAttempt(err) ==
    /\ lifecycle' = "idle"
    /\ lastError' = err
    /\ networkAbort' = "none"
    /\ lateStreams' = lateStreams \cup (IF networkAbort = "open" THEN {formTarget} ELSE {})
    /\ connectionFiber' = "none"
    /\ lateOpens' = (lateOpens \/ connectionFiber = "opening")
    /\ poll' = "none"
    /\ latePolls' = latePolls \cup (IF poll = "fiber" THEN {formTarget} ELSE {})
    /\ DropRefresh
    /\ addPortPending' = FALSE
    /\ lateAddPorts' = (lateAddPorts \/ addPortPending)
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, loadedTarget>>

FailRead ==
    IF lifecycle = "idle"
        THEN UNCHANGED <<lifecycle, lastError>>
        ELSE /\ lifecycle' = "degraded"
             /\ lastError' = TRUE

MarkLive ==
    IF lifecycle = "idle"
        THEN UNCHANGED <<lifecycle, lastError>>
        ELSE /\ lifecycle' = LiveKind
             /\ lastError' = FALSE

Init ==
    /\ mode \in Modes
    /\ formTarget = "A"
    /\ lifecycle = "idle"
    /\ lastError = FALSE
    /\ loadedTarget = "none"
    /\ networkAbort = "none"
    /\ connectionFiber = "none"
    /\ poll = "none"
    /\ refreshAbort = "none"
    /\ addPortPending = FALSE
    /\ lateStreams = {}
    /\ lateOpens = FALSE
    /\ latePolls = {}
    /\ lateRefreshes = {}
    /\ lateAddPorts = FALSE
    /\ lastStep = "current"

Connect ==
    /\ lifecycle = "idle"
    /\ lifecycle' = "connecting"
    /\ lastError' = FALSE
    /\ DropRefresh
    /\ addPortPending' = FALSE
    /\ lateAddPorts' = (lateAddPorts \/ addPortPending)
    /\ IF mode = "network"
          THEN /\ networkAbort' = "open"
               /\ lateStreams' = lateStreams \cup (IF networkAbort = "open" THEN {formTarget} ELSE {})
               /\ loadedTarget' = IF loadedTarget = formTarget THEN loadedTarget ELSE "none"
               /\ UNCHANGED <<connectionFiber, poll>>
          ELSE /\ connectionFiber' = "opening"
               /\ loadedTarget' = "none"
               /\ UNCHANGED <<networkAbort, lateStreams, poll>>
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lateOpens, latePolls>>

LegacyRetry ==
    /\ Variant = "legacy"
    /\ lifecycle = "degraded"
    /\ networkAbort = "open"
    /\ lifecycle' = "connecting"
    /\ lastError' = FALSE
    /\ lateStreams' = lateStreams \cup {formTarget}
    /\ DropRefresh
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, loadedTarget, networkAbort, connectionFiber, poll, addPortPending, lateOpens, latePolls, lateAddPorts>>

Retry ==
    \/ lifecycle = "idle" /\ lastError /\ Connect
    \/ LegacyRetry

Disconnect ==
    /\ StopShown
    /\ EndAttempt(FALSE)

Refresh ==
    /\ refreshAbort = "none"
    /\ \/ /\ mode = "network"
          /\ lifecycle \in {"idle", "live", "degraded"}
          /\ refreshAbort' = formTarget
          /\ loadedTarget' = IF lifecycle = "idle" /\ loadedTarget # formTarget THEN "none" ELSE loadedTarget
          /\ UNCHANGED poll
       \/ /\ mode = "serial"
          /\ lifecycle \in {"live", "degraded"}
          /\ poll = "timer"
          /\ poll' = "fiber"
          /\ UNCHANGED <<refreshAbort, loadedTarget>>
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, networkAbort, connectionFiber, addPortPending, late>>

SetTarget ==
    /\ lifecycle = "idle"
    /\ formTarget' = Other(formTarget)
    /\ IF KeepsRefreshOnEdit
          THEN UNCHANGED <<refreshAbort, lateRefreshes>>
          ELSE DropRefresh
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll, addPortPending, lateStreams, lateOpens, latePolls, lateAddPorts>>

SetMode ==
    /\ lifecycle = "idle"
    /\ mode' = OtherMode
    /\ lastError' = FALSE
    /\ loadedTarget' = "none"
    /\ IF KeepsRefreshOnEdit
          THEN UNCHANGED <<refreshAbort, lateRefreshes, addPortPending, lateAddPorts>>
          ELSE /\ DropRefresh
               /\ addPortPending' = FALSE
               /\ lateAddPorts' = (lateAddPorts \/ addPortPending)
    /\ lastStep' = "current"
    /\ UNCHANGED <<formTarget, lifecycle, networkAbort, connectionFiber, poll, lateStreams, lateOpens, latePolls>>

AddPort ==
    /\ mode = "serial"
    /\ lifecycle = "idle"
    /\ ~addPortPending
    /\ addPortPending' = TRUE
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll, refreshAbort, late>>

ApplyAddPort(outcome) ==
    /\ IF outcome \in Targets
          THEN /\ formTarget' = outcome
               /\ UNCHANGED <<lifecycle, lastError>>
          ELSE IF outcome = "failed"
                  THEN /\ lifecycle' = "idle"
                       /\ lastError' = TRUE
                       /\ UNCHANGED formTarget
                  ELSE UNCHANGED <<formTarget, lifecycle, lastError>>

AddPortSettled(outcome) ==
    /\ addPortPending
    /\ addPortPending' = FALSE
    /\ ApplyAddPort(outcome)
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, loadedTarget, networkAbort, connectionFiber, poll, refreshAbort, late>>

LateAddPortSettled(outcome) ==
    /\ lateAddPorts
    /\ lateAddPorts' = FALSE
    /\ IF Unguarded \/ Variant = "legacy"
          THEN ApplyAddPort(outcome)
          ELSE UNCHANGED <<formTarget, lifecycle, lastError>>
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, loadedTarget, networkAbort, connectionFiber, poll, refreshAbort, addPortPending, lateStreams, lateOpens, latePolls, lateRefreshes>>

StreamSnapshot ==
    /\ networkAbort = "open"
    /\ MarkLive
    /\ loadedTarget' = IF lifecycle = "idle" THEN loadedTarget ELSE formTarget
    /\ DropRefresh
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, addPortPending, lateStreams, lateOpens, latePolls, lateAddPorts>>

StreamError ==
    /\ networkAbort = "open"
    /\ IF lifecycle = "connecting" /\ EndsOnConnectingError
          THEN EndAttempt(TRUE)
          ELSE /\ IF lifecycle = "connecting" /\ Variant = "keepStreamOnConnectingError"
                     THEN /\ lifecycle' = "idle"
                          /\ lastError' = TRUE
                     ELSE FailRead
               /\ DropRefresh
               /\ lastStep' = "current"
               /\ UNCHANGED <<mode, formTarget, loadedTarget, networkAbort, connectionFiber, poll, addPortPending, lateStreams, lateOpens, latePolls, lateAddPorts>>

StreamRejected ==
    /\ networkAbort = "open"
    /\ EndAttempt(TRUE)

RestartStream ==
    /\ networkAbort = "open"
    /\ lifecycle # "idle"
    /\ lateStreams' = lateStreams \cup {formTarget}
    /\ DropRefresh
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll, addPortPending, lateOpens, latePolls, lateAddPorts>>

LateStreamEvent(t) ==
    /\ t \in lateStreams
    /\ lateStreams' = lateStreams \ {t}
    /\ IF Unguarded
          THEN /\ MarkLive
               /\ loadedTarget' = t
          ELSE UNCHANGED <<lifecycle, lastError, loadedTarget>>
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, refreshAbort, addPortPending, lateOpens, latePolls, lateRefreshes, lateAddPorts>>

PortReady ==
    /\ connectionFiber = "opening"
    /\ connectionFiber' = "open"
    /\ poll' = "fiber"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, refreshAbort, addPortPending, late>>

PortFailed(err) ==
    /\ connectionFiber = "opening"
    /\ EndAttempt(err)

LatePortReady ==
    /\ lateOpens
    /\ lateOpens' = FALSE
    /\ IF Unguarded
          THEN /\ connectionFiber' = "open"
               /\ poll' = "fiber"
          ELSE UNCHANGED <<connectionFiber, poll>>
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, refreshAbort, addPortPending, lateStreams, latePolls, lateRefreshes, lateAddPorts>>

FinishSerialPoll(ok) ==
    /\ poll = "fiber"
    /\ connectionFiber = "open"
    /\ IF ~ok /\ lifecycle = "connecting" /\ EndsOnConnectingError
          THEN EndAttempt(TRUE)
          ELSE /\ IF ok
                     THEN /\ MarkLive
                          /\ loadedTarget' = IF lifecycle = "idle" THEN loadedTarget ELSE formTarget
                     ELSE /\ IF lifecycle = "connecting" /\ Variant = "keepStreamOnConnectingError"
                                THEN /\ lifecycle' = "idle"
                                     /\ lastError' = TRUE
                                ELSE FailRead
                          /\ UNCHANGED loadedTarget
               /\ poll' = "timer"
               /\ lastStep' = "current"
               /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, refreshAbort, addPortPending, late>>

PollTimer ==
    /\ poll = "timer"
    /\ connectionFiber = "open"
    /\ poll' = "fiber"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, refreshAbort, addPortPending, late>>

PortLost ==
    /\ connectionFiber = "open"
    /\ EndAttempt(TRUE)

LateSerialPoll(t) ==
    /\ t \in latePolls
    /\ latePolls' = latePolls \ {t}
    /\ IF Unguarded
          THEN /\ MarkLive
               /\ loadedTarget' = t
          ELSE UNCHANGED <<lifecycle, lastError, loadedTarget>>
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, refreshAbort, addPortPending, lateStreams, lateOpens, lateRefreshes, lateAddPorts>>

ApplyRefresh(t, ok) ==
    /\ IF ok
          THEN /\ loadedTarget' = t
               /\ IF lifecycle = "idle"
                     THEN /\ lastError' = FALSE
                          /\ UNCHANGED lifecycle
                     ELSE MarkLive
          ELSE /\ UNCHANGED loadedTarget
               /\ IF lifecycle = "idle"
                     THEN /\ lastError' = TRUE
                          /\ UNCHANGED lifecycle
                     ELSE FailRead

RefreshSettled(ok) ==
    /\ refreshAbort \in Targets
    /\ refreshAbort' = "none"
    /\ ApplyRefresh(refreshAbort, ok)
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, addPortPending, late>>

LateRefreshSettled(t, ok) ==
    /\ t \in lateRefreshes
    /\ lateRefreshes' = lateRefreshes \ {t}
    /\ IF Unguarded
          THEN ApplyRefresh(t, ok)
          ELSE UNCHANGED <<lifecycle, lastError, loadedTarget>>
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, refreshAbort, addPortPending, lateStreams, lateOpens, latePolls, lateAddPorts>>

UserStep ==
    \/ Connect
    \/ Retry
    \/ Disconnect
    \/ Refresh
    \/ SetTarget
    \/ SetMode
    \/ AddPort

DeviceStep ==
    \/ StreamSnapshot
    \/ StreamError
    \/ StreamRejected
    \/ RestartStream
    \/ PortReady
    \/ \E err \in BOOLEAN : PortFailed(err)
    \/ \E ok \in BOOLEAN : FinishSerialPoll(ok)
    \/ PollTimer
    \/ PortLost
    \/ \E ok \in BOOLEAN : RefreshSettled(ok)
    \/ \E outcome \in Targets \cup {"failed", "cancelled"} : AddPortSettled(outcome)

LateStep ==
    \/ \E t \in Targets : LateStreamEvent(t)
    \/ LatePortReady
    \/ \E t \in Targets : LateSerialPoll(t)
    \/ \E t \in Targets, ok \in BOOLEAN : LateRefreshSettled(t, ok)
    \/ \E outcome \in Targets \cup {"failed", "cancelled"} : LateAddPortSettled(outcome)

Next == UserStep \/ DeviceStep \/ LateStep

Spec == Init /\ [][Next]_vars /\ WF_vars(Disconnect)

TypeOK ==
    /\ Variant \in Variants
    /\ mode \in Modes
    /\ formTarget \in Targets
    /\ lifecycle \in Kinds
    /\ lastError \in BOOLEAN
    /\ (lifecycle \in {"connecting", "live"} => ~lastError)
    /\ (lifecycle = "degraded" => lastError)
    /\ loadedTarget \in Targets \cup {"none"}
    /\ networkAbort \in {"none", "open"}
    /\ (networkAbort = "open" => mode = "network")
    /\ connectionFiber \in {"none", "opening", "open"}
    /\ (connectionFiber # "none" => mode = "serial")
    /\ poll \in {"none", "timer", "fiber"}
    /\ (poll # "none" => connectionFiber = "open")
    /\ refreshAbort \in Targets \cup {"none"}
    /\ addPortPending \in BOOLEAN
    /\ lateStreams \subseteq Targets
    /\ lateOpens \in BOOLEAN
    /\ latePolls \subseteq Targets
    /\ lateRefreshes \subseteq Targets
    /\ lateAddPorts \in BOOLEAN
    /\ lastStep \in {"current", "late"}

StopAvailable == Locked => ENABLED Disconnect

IdleReleasesResources == lifecycle = "idle" => ~ResourceActive

LateCompletionsInert == [][lastStep' = "late" => UNCHANGED core]_vars

LoadedMatchesForm == [][loadedTarget' # loadedTarget /\ loadedTarget' # "none" => loadedTarget' = formTarget']_vars

Recoverable == Locked ~> EditableIdle
====
