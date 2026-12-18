---- MODULE ConnectionLifecycle ----
EXTENDS Naturals

CONSTANT Variant

Variants == {"fixed", "legacy", "keepStreamOnConnectingError", "noGenerationGuard", "noRefreshAbandon", "staleSameLabelRefresh", "noPortListGuard", "connectedStatusName"}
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
    refreshValid,
    refreshing,
    refreshQueued,
    addPortPending,
    pendingSelect,
    listPending,
    lateStreams,
    lateOpens,
    latePolls,
    lateRefreshes,
    lateAddPorts,
    lateLists,
    commitSrc,
    lastStep

observed == <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll>>
refreshVars == <<refreshAbort, refreshValid, refreshing, refreshQueued, lateRefreshes>>
chooserVars == <<addPortPending, lateAddPorts>>
listVars == <<pendingSelect, listPending, lateLists>>
vars == <<observed, refreshVars, chooserVars, listVars, lateStreams, lateOpens, latePolls, commitSrc, lastStep>>

Other(t) == IF t = "A" THEN "B" ELSE "A"
OtherMode == IF mode = "network" THEN "serial" ELSE "network"
Unguarded == Variant = "noGenerationGuard"
KeepsRefreshOnEdit == Variant \in {"legacy", "noRefreshAbandon"}
EndsOnConnectingError == Variant \notin {"legacy", "keepStreamOnConnectingError"}
GuardsPortLists == Variant \notin {"legacy", "noPortListGuard"}
LiveKind == IF Variant = "connectedStatusName" THEN "connected" ELSE "live"

Locked == lifecycle \in {"connecting", "live", "degraded"}
StopShown == IF Variant = "legacy" THEN lifecycle \in {"connecting", "live"} ELSE Locked
ResourceActive == networkAbort = "open" \/ connectionFiber # "none" \/ poll # "none"
EditableIdle == lifecycle = "idle" /\ ~ResourceActive

OwnedRefresh == IF refreshAbort = "none" THEN {} ELSE {refreshAbort}

DropRefresh ==
    /\ refreshAbort' = "none"
    /\ refreshValid' = FALSE
    /\ refreshing' = FALSE
    /\ refreshQueued' = FALSE
    /\ lateRefreshes' = lateRefreshes \cup OwnedRefresh

InvalidateRefresh ==
    /\ refreshValid' = FALSE
    /\ UNCHANGED <<refreshAbort, refreshing, refreshQueued, lateRefreshes>>

StaleChooser ==
    /\ addPortPending' = FALSE
    /\ lateAddPorts' = (lateAddPorts \/ addPortPending)

EndAttempt(err, lateListsNext) ==
    /\ lifecycle' = "idle"
    /\ lastError' = err
    /\ networkAbort' = "none"
    /\ lateStreams' = lateStreams \cup (IF networkAbort = "open" THEN {formTarget} ELSE {})
    /\ connectionFiber' = "none"
    /\ lateOpens' = (lateOpens \/ connectionFiber = "opening")
    /\ poll' = "none"
    /\ latePolls' = latePolls \cup (IF poll = "fiber" THEN {formTarget} ELSE {})
    /\ DropRefresh
    /\ StaleChooser
    /\ pendingSelect' = "none"
    /\ listPending' = FALSE
    /\ lateLists' = lateListsNext
    /\ commitSrc' = "none"
    /\ UNCHANGED <<mode, formTarget, loadedTarget>>

EndCurrentAttempt(err) ==
    /\ EndAttempt(err, lateLists \/ listPending)
    /\ lastStep' = "current"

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

Commit(t) ==
    /\ loadedTarget' = t
    /\ commitSrc' = t

CommitIfAttempt ==
    IF lifecycle = "idle"
        THEN /\ UNCHANGED loadedTarget
             /\ commitSrc' = "none"
        ELSE Commit(formTarget)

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
    /\ refreshValid = FALSE
    /\ refreshing = FALSE
    /\ refreshQueued = FALSE
    /\ addPortPending = FALSE
    /\ pendingSelect = "none"
    /\ listPending = FALSE
    /\ lateStreams = {}
    /\ lateOpens = FALSE
    /\ latePolls = {}
    /\ lateRefreshes = {}
    /\ lateAddPorts = FALSE
    /\ lateLists = FALSE
    /\ commitSrc = "none"
    /\ lastStep = "current"

Connect ==
    /\ lifecycle = "idle"
    /\ lifecycle' = "connecting"
    /\ lastError' = FALSE
    /\ DropRefresh
    /\ StaleChooser
    /\ pendingSelect' = "none"
    /\ listPending' = FALSE
    /\ lateLists' = (lateLists \/ listPending)
    /\ IF mode = "network"
          THEN /\ networkAbort' = "open"
               /\ lateStreams' = lateStreams \cup (IF networkAbort = "open" THEN {formTarget} ELSE {})
               /\ loadedTarget' = IF loadedTarget = formTarget THEN loadedTarget ELSE "none"
               /\ UNCHANGED <<connectionFiber, poll>>
          ELSE /\ connectionFiber' = "opening"
               /\ loadedTarget' = "none"
               /\ UNCHANGED <<networkAbort, lateStreams, poll>>
    /\ commitSrc' = "none"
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
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, loadedTarget, networkAbort, connectionFiber, poll, chooserVars, listVars, lateOpens, latePolls>>

Retry ==
    \/ lifecycle = "idle" /\ lastError /\ Connect
    \/ LegacyRetry

Disconnect ==
    /\ StopShown
    /\ EndCurrentAttempt(FALSE)

Refresh ==
    /\ ~refreshing
    /\ \/ /\ mode = "network"
          /\ lifecycle \in {"idle", "live", "degraded"}
          /\ refreshAbort' = formTarget
          /\ refreshValid' = TRUE
          /\ loadedTarget' = IF lifecycle = "idle" /\ loadedTarget # formTarget THEN "none" ELSE loadedTarget
          /\ UNCHANGED <<poll, refreshQueued>>
       \/ /\ mode = "serial"
          /\ lifecycle \in {"live", "degraded"}
          /\ IF poll = "fiber"
                THEN /\ refreshQueued' = TRUE
                     /\ UNCHANGED poll
                ELSE /\ poll' = "fiber"
                     /\ UNCHANGED refreshQueued
          /\ UNCHANGED <<refreshAbort, refreshValid, loadedTarget>>
    /\ refreshing' = TRUE
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, networkAbort, connectionFiber, lateRefreshes, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

KeepsThisRefresh ==
    \/ KeepsRefreshOnEdit
    \/ Variant = "staleSameLabelRefresh" /\ refreshAbort # "none" /\ refreshAbort = loadedTarget

SetTarget ==
    /\ lifecycle = "idle"
    /\ formTarget' = Other(formTarget)
    /\ IF KeepsThisRefresh
          THEN UNCHANGED refreshVars
          ELSE DropRefresh
    /\ pendingSelect' = "none"
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll, chooserVars, listPending, lateLists, lateStreams, lateOpens, latePolls>>

SetMode ==
    /\ lifecycle = "idle"
    /\ mode' = OtherMode
    /\ lastError' = FALSE
    /\ loadedTarget' = "none"
    /\ IF KeepsRefreshOnEdit
          THEN UNCHANGED refreshVars
          ELSE DropRefresh
    /\ StaleChooser
    /\ pendingSelect' = "none"
    /\ listPending' = (OtherMode = "serial")
    /\ lateLists' = (lateLists \/ listPending)
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<formTarget, lifecycle, networkAbort, connectionFiber, poll, lateStreams, lateOpens, latePolls>>

AddPort ==
    /\ mode = "serial"
    /\ lifecycle = "idle"
    /\ ~addPortPending
    /\ addPortPending' = TRUE
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<observed, refreshVars, lateAddPorts, listVars, lateStreams, lateOpens, latePolls>>

ApplyChooser(outcome) ==
    /\ IF outcome \in Targets
          THEN /\ pendingSelect' = outcome
               /\ listPending' = TRUE
               /\ lateLists' = (lateLists \/ listPending)
               /\ UNCHANGED lastError
          ELSE /\ lastError' = (lastError \/ outcome = "failed")
               /\ UNCHANGED <<pendingSelect, listPending, lateLists>>

ChooserSettled(outcome) ==
    /\ addPortPending
    /\ addPortPending' = FALSE
    /\ ApplyChooser(outcome)
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, loadedTarget, networkAbort, connectionFiber, poll, refreshVars, lateAddPorts, lateStreams, lateOpens, latePolls>>

LateChooserSettled(outcome) ==
    /\ lateAddPorts
    /\ lateAddPorts' = FALSE
    /\ IF Unguarded \/ Variant = "legacy"
          THEN ApplyChooser(outcome)
          ELSE UNCHANGED <<lastError, pendingSelect, listPending, lateLists>>
    /\ commitSrc' = "none"
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, lifecycle, loadedTarget, networkAbort, connectionFiber, poll, refreshVars, addPortPending, lateStreams, lateOpens, latePolls>>

ListRequest ==
    /\ listPending' = TRUE
    /\ lateLists' = (lateLists \/ listPending)
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<observed, refreshVars, chooserVars, pendingSelect, lateStreams, lateOpens, latePolls>>

PortGone(found) == connectionFiber = "open" /\ formTarget \notin found

ApplySelection(found) ==
    IF mode = "network"
        THEN UNCHANGED <<formTarget, pendingSelect>>
    ELSE IF pendingSelect \in found
        THEN /\ formTarget' = pendingSelect
             /\ pendingSelect' = "none"
        ELSE /\ formTarget' = IF lifecycle = "idle" /\ formTarget \notin found /\ Other(formTarget) \in found
                                 THEN Other(formTarget)
                                 ELSE formTarget
             /\ UNCHANGED pendingSelect

KeepAttempt ==
    /\ commitSrc' = "none"
    /\ UNCHANGED <<mode, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll, refreshVars, chooserVars, lateStreams, lateOpens, latePolls>>

ListSettled(found) ==
    /\ listPending
    /\ IF PortGone(found)
          THEN EndAttempt(TRUE, lateLists)
          ELSE /\ ApplySelection(found)
               /\ listPending' = FALSE
               /\ UNCHANGED lateLists
               /\ KeepAttempt
    /\ lastStep' = "current"

LateListSettled(found) ==
    /\ lateLists
    /\ IF GuardsPortLists
          THEN /\ lateLists' = FALSE
               /\ UNCHANGED <<formTarget, pendingSelect, listPending>>
               /\ KeepAttempt
          ELSE IF PortGone(found)
                  THEN EndAttempt(TRUE, listPending)
                  ELSE /\ ApplySelection(found)
                       /\ lateLists' = FALSE
                       /\ UNCHANGED listPending
                       /\ KeepAttempt
    /\ lastStep' = "late"

StreamSnapshot ==
    /\ networkAbort = "open"
    /\ MarkLive
    /\ CommitIfAttempt
    /\ InvalidateRefresh
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

StreamTick ==
    /\ networkAbort = "open"
    /\ MarkLive
    /\ InvalidateRefresh
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, loadedTarget, networkAbort, connectionFiber, poll, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

StreamError ==
    /\ networkAbort = "open"
    /\ IF lifecycle = "connecting" /\ EndsOnConnectingError
          THEN EndCurrentAttempt(TRUE)
          ELSE /\ IF lifecycle = "connecting" /\ Variant = "keepStreamOnConnectingError"
                     THEN /\ lifecycle' = "idle"
                          /\ lastError' = TRUE
                     ELSE FailRead
               /\ InvalidateRefresh
               /\ commitSrc' = "none"
               /\ lastStep' = "current"
               /\ UNCHANGED <<mode, formTarget, loadedTarget, networkAbort, connectionFiber, poll, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

StreamRejected ==
    /\ networkAbort = "open"
    /\ EndCurrentAttempt(TRUE)

RestartStream ==
    /\ networkAbort = "open"
    /\ lifecycle # "idle"
    /\ lateStreams' = lateStreams \cup {formTarget}
    /\ InvalidateRefresh
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, poll, chooserVars, listVars, lateOpens, latePolls>>

LateStreamEvent(t) ==
    /\ t \in lateStreams
    /\ lateStreams' = lateStreams \ {t}
    /\ IF Unguarded
          THEN /\ MarkLive
               /\ Commit(t)
          ELSE /\ UNCHANGED <<lifecycle, lastError, loadedTarget>>
               /\ commitSrc' = "none"
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, refreshVars, chooserVars, listVars, lateOpens, latePolls>>

PortReady ==
    /\ connectionFiber = "opening"
    /\ connectionFiber' = "open"
    /\ poll' = "fiber"
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, refreshVars, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

PortFailed(err) ==
    /\ connectionFiber = "opening"
    /\ EndCurrentAttempt(err)

LatePortReady ==
    /\ lateOpens
    /\ lateOpens' = FALSE
    /\ IF Unguarded
          THEN /\ connectionFiber' = "open"
               /\ poll' = "fiber"
          ELSE UNCHANGED <<connectionFiber, poll>>
    /\ commitSrc' = "none"
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, refreshVars, chooserVars, listVars, lateStreams, latePolls>>

AfterSerialPoll ==
    IF refreshQueued
        THEN /\ poll' = "fiber"
             /\ refreshQueued' = FALSE
             /\ UNCHANGED refreshing
        ELSE /\ poll' = "timer"
             /\ refreshing' = FALSE
             /\ UNCHANGED refreshQueued

FinishSerialPoll(ok) ==
    /\ poll = "fiber"
    /\ connectionFiber = "open"
    /\ IF ~ok /\ lifecycle = "connecting" /\ EndsOnConnectingError
          THEN EndCurrentAttempt(TRUE)
          ELSE /\ IF ok
                     THEN /\ MarkLive
                          /\ CommitIfAttempt
                     ELSE /\ IF lifecycle = "connecting" /\ Variant = "keepStreamOnConnectingError"
                                THEN /\ lifecycle' = "idle"
                                     /\ lastError' = TRUE
                                ELSE FailRead
                          /\ UNCHANGED loadedTarget
                          /\ commitSrc' = "none"
               /\ AfterSerialPoll
               /\ lastStep' = "current"
               /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, refreshAbort, refreshValid, lateRefreshes, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

PollTimer ==
    /\ poll = "timer"
    /\ connectionFiber = "open"
    /\ poll' = "fiber"
    /\ commitSrc' = "none"
    /\ lastStep' = "current"
    /\ UNCHANGED <<mode, formTarget, lifecycle, lastError, loadedTarget, networkAbort, connectionFiber, refreshVars, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

PortLost ==
    /\ connectionFiber = "open"
    /\ EndCurrentAttempt(TRUE)

LateSerialPoll(t) ==
    /\ t \in latePolls
    /\ latePolls' = latePolls \ {t}
    /\ IF Unguarded
          THEN /\ MarkLive
               /\ Commit(t)
          ELSE /\ UNCHANGED <<lifecycle, lastError, loadedTarget>>
               /\ commitSrc' = "none"
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, refreshVars, chooserVars, listVars, lateStreams, lateOpens>>

ApplyRefresh(t, ok) ==
    IF ok
        THEN /\ Commit(t)
             /\ IF lifecycle = "idle"
                   THEN /\ lastError' = FALSE
                        /\ UNCHANGED lifecycle
                   ELSE MarkLive
        ELSE /\ UNCHANGED loadedTarget
             /\ commitSrc' = "none"
             /\ IF lifecycle = "idle"
                   THEN /\ lastError' = TRUE
                        /\ UNCHANGED lifecycle
                   ELSE FailRead

RefreshSettled(ok) ==
    /\ refreshAbort \in Targets
    /\ refreshAbort' = "none"
    /\ refreshValid' = FALSE
    /\ refreshing' = FALSE
    /\ IF refreshValid
          THEN /\ ApplyRefresh(refreshAbort, ok)
               /\ lastStep' = "current"
          ELSE /\ UNCHANGED <<lifecycle, lastError, loadedTarget>>
               /\ commitSrc' = "none"
               /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, refreshQueued, lateRefreshes, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

LateRefreshSettled(t, ok) ==
    /\ t \in lateRefreshes
    /\ lateRefreshes' = lateRefreshes \ {t}
    /\ IF Unguarded
          THEN ApplyRefresh(t, ok)
          ELSE /\ UNCHANGED <<lifecycle, lastError, loadedTarget>>
               /\ commitSrc' = "none"
    /\ lastStep' = "late"
    /\ UNCHANGED <<mode, formTarget, networkAbort, connectionFiber, poll, refreshAbort, refreshValid, refreshing, refreshQueued, chooserVars, listVars, lateStreams, lateOpens, latePolls>>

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
    \/ StreamTick
    \/ StreamError
    \/ StreamRejected
    \/ RestartStream
    \/ PortReady
    \/ \E err \in BOOLEAN : PortFailed(err)
    \/ \E ok \in BOOLEAN : FinishSerialPoll(ok)
    \/ PollTimer
    \/ PortLost
    \/ \E ok \in BOOLEAN : RefreshSettled(ok)
    \/ \E outcome \in Targets \cup {"failed", "cancelled"} : ChooserSettled(outcome)
    \/ ListRequest
    \/ \E found \in SUBSET Targets : ListSettled(found)

LateStep ==
    \/ \E t \in Targets : LateStreamEvent(t)
    \/ LatePortReady
    \/ \E t \in Targets : LateSerialPoll(t)
    \/ \E t \in Targets, ok \in BOOLEAN : LateRefreshSettled(t, ok)
    \/ \E outcome \in Targets \cup {"failed", "cancelled"} : LateChooserSettled(outcome)
    \/ \E found \in SUBSET Targets : LateListSettled(found)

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
    /\ refreshValid \in BOOLEAN
    /\ (refreshValid => refreshAbort # "none")
    /\ refreshing \in BOOLEAN
    /\ (mode = "network" => (refreshing <=> refreshAbort # "none"))
    /\ refreshQueued \in BOOLEAN
    /\ (refreshQueued => refreshing /\ poll = "fiber")
    /\ addPortPending \in BOOLEAN
    /\ pendingSelect \in Targets \cup {"none"}
    /\ (pendingSelect # "none" => lifecycle = "idle" /\ mode = "serial")
    /\ listPending \in BOOLEAN
    /\ lateStreams \subseteq Targets
    /\ lateOpens \in BOOLEAN
    /\ latePolls \subseteq Targets
    /\ lateRefreshes \subseteq Targets
    /\ lateAddPorts \in BOOLEAN
    /\ lateLists \in BOOLEAN
    /\ commitSrc \in Targets \cup {"none"}
    /\ lastStep \in {"current", "late"}

StopAvailable == Locked => ENABLED Disconnect

IdleReleasesResources == lifecycle = "idle" => ~ResourceActive

LateCompletionsInert == [][lastStep' = "late" => UNCHANGED observed /\ commitSrc' = "none"]_vars

LoadedMatchesForm == [][commitSrc' # "none" => commitSrc' = formTarget']_vars

Recoverable == Locked ~> EditableIdle
====
