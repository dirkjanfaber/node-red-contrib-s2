# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

### Fixed

- `s2-ombc` and `s2-resource` with OMBC ignored a mode that the flow confirmed while the CEM had another control type selected or was disconnected ("OMBC not selected - confirm ignored"). When the CEM selected OMBC again, it got the mode from before: for example on, for a heater that the flow had switched off. A flow that only reports changes never corrected it, so the CEM kept the wrong mode. Such a confirmation now becomes the default, and the CEM gets it. A disconnect now clears the CEM's status, as selecting another control type does. A redeploy no longer resets the status to the *Default mode* of `s2-resource` once a mode was confirmed, unless the *Default mode* was changed. A stored mode that was deleted from the operation modes is no longer reported. (#160)
- The editor kept an `s2-rm` marked invalid ("Another s2-rm uses the same s2-rm-config") after the other `s2-rm` on that config was deleted, for example when a flow was imported as a copy and the old tab was deleted next. It now checks the other `s2-rm` nodes again whenever one is added, removed or edited.

## [1.2.0]

### Added

- `s2-resource`: FRBC as a built-in control type, next to OMBC and None. Pick a preset (battery, hot water boiler, heat pump buffer or custom), enter the capacity or tank volume and the power range of each operation mode, and the node works out the fill rates. The fill level goes in as a plain number on the input; instructions come out as in `s2-frbc`, confirmed by the flow or by the new *Auto-confirm instructions* option. More complex setups can edit the JSON, or use `s2-frbc`. New example: `s2-resource-frbc-boiler`. (#125)
- `s2-frbc` accepts a `PowerMeasurement` on its input, as `s2-ombc` does. (#125)
- `s2-cem-sim`: a CEM simulator, to test a resource manager flow without a real CEM. Point an `s2-cem-config` at `ws://127.0.0.1:<port>/`. It selects OMBC, FRBC or PEBC, sends instructions on input, and outputs every S2 message it receives and sends. WebSocket only, so not for `s2-dbus`. New example: `cem-simulator-quickstart`. (#127)
- S2 Connect pairing for `s2-resource` and `s2-websocket`. Set `Connection: S2 Connect` and the CEM's pairing URL in `s2-cem-config`, then pair a resource with the pairing code the CEM shows. Each session then starts with S2 Connect's session initiation and no Handshake. The pairing survives a restart. (#131)
- Example `cem-simulator-dashboard`: a simulated battery and `s2-cem-sim` on a Node-RED Dashboard 2.0 page, to send instructions and see the state of charge. Needs `@flowfuse/node-red-dashboard`; the package itself doesn't depend on it. (#128)
- `s2-cem-sim`: a `PriceProfile` input replays a day-ahead price profile. At each price, OMBC and FRBC resources get the mode that consumes the most electric power when cheap and the least when expensive. **Speed** replays a day in minutes. New example: `cem-simulator-price-replay`. (#129)
- Examples with node-red-contrib-victron, each against `s2-cem-sim`: `victron-ess-battery-frbc` (an ESS battery as FRBC, on the Multi's AC power setpoint), `victron-evcs-ombc` (an EV Charging Station as OMBC) and `victron-ess-grid-pebc` (a PEBC envelope on the ESS grid setpoint and feed-in limit). They need a GX device or the Venus OS container. (#130)
- Example `s2-connect-pairing`: a PEBC resource paired with a CEM that uses S2 Connect, step by step.
- `s2-pebc`: an `Abort` command on the input gives up on an instruction, for example when the device cannot keep to the limit. Its slots are dropped as after a revoke, and the CEM gets `ABORTED`. Output 1 now carries the `instructionId` of the active element.

### Fixed

- `s2-pebc` restored the last instruction after a restart when it had been revoked, and reported `STARTED` for it again.
- `s2-ombc` and `s2-resource` with OMBC reported a stale mode when a CEM selected OMBC again after selecting another control type: the default status, the mode confirmed before any CEM selected OMBC, instead of the mode confirmed last. Every confirmed mode now also becomes the default.
- `s2-dbus` and `s2-resource` with Transport: D-Bus did not set a power reading sent as `values` in the S2 shape (`[{ commodity_quantity, value }]`), which `s2-ombc` accepts, and warned instead. With built-in FRBC the reading was lost. They now take it, and warn when no entry matches the configured Power Meas. (#125)
- `s2-rm` and `s2-resource` accepted a `RevokeObject` whose `object_type` named another control type than the open instruction with that ID. A queued instruction was then revoked anyway, and one already passed on to the flow got OK without a `REVOKED`. They now answer such a revoke with `PERMANENT_ERROR`. (#123)
- `s2-rm` and `s2-resource` answered OK to every revoke of a PEBC instruction, also one that `s2-pebc` no longer held, for example after it was revoked already. They now answer OK only after the instruction is reported `REVOKED`, and `PERMANENT_ERROR` if that doesn't happen within 2 seconds. A flow that handles PEBC instructions without `s2-pebc` must send an `InstructionStatus` command with `REVOKED` to get OK. (#122)

## [1.1.1]

### Changed

- `dbus-native-victron` is now required at `^0.4.13`, which loads `xml2js` only when it introspects and has its dependencies updated for `npm audit`.

### Fixed

- `s2-ombc-config`, `s2-pebc-config` and `s2-resource`: pressing Cancel or Done just after an edit could enable or disable the Update or Done button of the next dialog, and logged `cannot call methods on typedInput prior to initialization` in the browser console. The button now also stays disabled while the edit is being checked, and errors show one per line. (#102)
- After a partial deploy that restarted `s2-frbc`, instructions it restored from context stayed open when the CEM had switched to another control type meanwhile. `s2-rm`'s `ReplaySelection` now replays every connected CEM's selection, of any control type, and no longer needs `controlType`. `s2-frbc` then reports those instructions `ABORTED` and tells the flow `Deselected`. If the CEM disconnects or reconnects first, the instructions are dropped and the flow still gets `Deselected`. `s2-ombc` ignores a replayed selection; a flow on the "from CEM" output can tell one apart by `payload.replay`. (#106)
- `s2-rm` and `s2-resource` accepted a `Connect` for a second CEM while another was connected, and ran both sessions. S2 allows one CEM per resource manager, so they now refuse the second CEM with an error naming both. The transports in this package always connect as one CEM, so only a custom transport or an injected `Connect` can hit this. (#103)
- `s2-rm` and `s2-resource` answered every `RevokeObject` with OK, also for an unknown or finished instruction. With *Skip instruction status updates* on, they sent no `REVOKED` for a revoked queued instruction. They now reject a revoke for an unknown or finished instruction with `PERMANENT_ERROR`, and also for an OMBC or PPBC instruction already passed on to the flow, as nothing revokes it there; an instruction from an earlier session counts as unknown, except a PEBC instruction, which `s2-pebc` keeps across sessions. A queued instruction always gets `REVOKED` before the OK. A revoked queued PPBC instruction was not removed at all; it now is. (#97)

## [1.1.0]

### Added

- `s2-frbc` and `s2-frbc-config`: Fill Rate Based Control (FRBC), wired next to `s2-rm` like `s2-ombc`. `s2-frbc-config` holds the FRBC system description (actuators, operation modes, storage) and leakage behaviour as JSON, starts from a working example (a heat pump heating a buffer tank), and is checked against the S2 schema and for consistency (unique ids, transitions and timers that exist, contiguous element fill level ranges, one power range per commodity quantity) while you edit. When a CEM selects FRBC, `s2-frbc` sends the system description and leakage behaviour, then the last known fill level, actuator states, running timers, usage forecast and fill level target profile, so a CEM can plan without the flow resending anything. It resolves each `FRBC.Instruction` into an `ActuatorInstruction` with the actuator, mode, factor, and the fill rate and power at the current fill level, and aborts instructions for unknown actuators or modes, for a mode not available at the current fill level (a fill level outside the storage range, or an abnormal condition, uses the mode's nearest element instead), and for an abnormal-condition-only mode outside an abnormal condition. Flow input topics `StorageStatus`, `ActuatorConfirmation`, `UsageForecast`, `FillLevelTargetProfile` and `TimerStatus` become the matching FRBC messages; an `ActuatorConfirmation` also starts the timers of the transition taken. Every instruction ends in a final status, as S2 requires: `SUCCEEDED` for all open instructions a confirmation fulfils, `ABORTED` for one overtaken by a newer instruction for another mode of the same actuator (or by a confirmed newer one), `REVOKED` - plus a `Revoked` message to the flow - for one the CEM revokes after it was passed on. `{ revoke: true }` on `UsageForecast` or `FillLevelTargetProfile` stops replaying the last one; S2 JSON has no message to revoke it at the CEM. Open instructions are kept in node context, so they still get their final status after a deploy that restarts only `s2-frbc`. New example: `frbc-quickstart`.
- `s2-rm`: the `SystemDescription` and `UpdateStatus` commands accept an `frbc` payload next to `ombc`, so FRBC messages are schema-checked and retried like the others.
- `s2-rm`: new `ReplaySelection` command (`{ command: 'ReplaySelection', controlType }`). For every connected CEM that has that control type selected, `s2-rm` emits the selection again on its "from CEM" output, marked `replay: true`; nothing goes to the CEM. `s2-frbc` sends it when it starts, so after a partial deploy (for example an edited `s2-frbc-config`) it sends the new system description to a CEM that kept FRBC selected.

### Fixed

- The `s2-dbus` tooltip in the palette no longer runs past its edge: it now shows one short sentence, and the long D-Bus service name moved to the help text. (#93)
- Two `s2-rm` or `s2-resource` nodes on one tab shared one queue for instructions with a later `execution_time`. One could carry out the other's instructions, or drop them when its own CEM connected, disconnected or switched control type. Each now has its own queue. Instructions queued before the update are not carried out.
- `s2-rm` emitted an instruction queued for a later `execution_time` even after the CEM had disconnected or switched to another control type. Now it reports such an instruction `ABORTED` after a switch, and drops it after a disconnect or reconnect.
- `MessageType.FRBC_LEAKAGE_BEHAVIOUR`, exported by the package's library entry point, was `'FRBC.LeakagebBehaviour'`; it is now the S2 message type `'FRBC.LeakageBehaviour'`.

## [1.0.0]

First stable release. No functional changes since 0.9.7.

## [0.9.7]

### Added

- `s2-ombc` and `s2-resource` (built-in OMBC): a `ModeRequest` now explains itself. Its payload is `{ message, modes }` instead of `null`: `message` says no operation mode is known yet, and `modes` lists every configured mode as `{ id, index, label }`, any of which works as a `ModeConfirmation` payload. The node shows a yellow `waiting for ModeConfirmation` status until a mode is confirmed; an instruction arriving before that shows `instructed: <mode> - waiting for ModeConfirmation`, so the status never looks settled while the flow still owes a confirmation. This only applies to newly added nodes (from the palette, or the shipped examples): nodes already in your flows keep sending `null`, and their edit dialog offers "Update to latest" to switch.
- `s2-resource` (`Transport: WebSocket`): the Resource ID is shown on the Connection tab, under the CEM picker, and can be replaced with the ID a CEM expects - for CEMs that only accept pre-registered resources. It must be 2-64 letters, digits, `-`, `_` or `:` and not used by another S2 node (otherwise the node is marked invalid); a non-UUID is accepted with a warning, since CEMs built on s2python only accept UUIDs. Emptying the field generates a new ID. It stays hidden for D-Bus and External, except inside a subflow.
- Subflows: the resource ID of an `s2-resource` or `s2-rm-config` may be `${NAME}` (or Node-RED's older `$(NAME)`), which Node-RED fills in per subflow instance from its properties, so each instance is its own resource. Inside a subflow, `s2-resource` shows the Resource ID field for every transport. A node whose variable isn't set refuses to start with a red `resource ID variable not set` status; one whose variable resolves to a value outside the S2 ID format refuses with `invalid resource ID`. Outside a subflow, `s2-resource` also shows the field whenever it holds such a reference, so it can be replaced.

### Fixed

- `s2-resource` with a built-in control type shows its connection and its control-type state together, e.g. `CEM connected (opportunity_loads) - NC,OMBC | Confirmed: Off`, instead of whichever was set last. A confirmed mode no longer hides whether a CEM is connected; a waiting state (e.g. `waiting for ModeConfirmation`) turns the status yellow.
- The S2 nodes' edit dialogs follow the Node-RED editor theme. With a dark theme (e.g. `dark-modern` or `midnight-red` from `@node-red-contrib-themes/theme-collection`), the hint boxes and active tabs were white blocks and some labels were nearly unreadable; colours now come from the theme's own variables. The default light theme looks the same, except that warning boxes show their text in the normal text colour, with the amber border and tint carrying the warning.
- Packaging: `npm pack` from a source checkout (e.g. a GitHub tag tarball) no longer produces a package without `dist/` - it now builds first, or fails loudly when devDependencies are missing. Repacking the published npm tarball (as the Venus OS recipe does) needs no build and keeps `dist/`.
- Packaging: `node-red` is no longer a peer dependency, so a plain production install (`npm install --omit=dev`, as the Venus OS recipe runs) no longer pulls in a second copy of Node-RED (about 120 MB). The Node-RED version requirement stays in `node-red.version` (`>=4.1.0`), which is what the palette manager checks; palette installs are unaffected.
- `s2-resource` with `Control type: None` is no longer marked invalid in the editor ("Invalid JSON data: Unexpected end of JSON input"), so deploying no longer warns that the workspace contains nodes that are not properly configured (#69). Its empty system description is now accepted; a malformed one is still flagged.
- `s2-resource` and `s2-rm-config` get a new resource ID when a copy of the node itself is added in the editor - a copy-paste, or a flow or example imported again with "Import copy" (including imports that bring their own flow tab) - instead of keeping the original's. A copy-pasted `s2-rm` keeps using the original's `s2-rm-config`, so both would share one resource ID: the editor now marks the copy invalid until it gets its own `s2-rm-config`. A CEM tells resources apart by resource ID alone, so two resources sharing one were merged on the CEM side: GX Opportunity Loads showed one load twice and lost the other, with control behaving randomly. A cut-and-paste, a first-time import and a fresh node from the palette keep or get a single ID as before; deployed flows are not changed when the editor loads or reloads them. A node dropped from the palette now gets its resource ID straight away, instead of only once its edit dialog is opened.
- The `s2-dbus-quickstart` example no longer shares its resource ID with `boiler-ombc-demo`.

### Changed

- **Behaviour change:** `s2-resource` and `s2-rm` now refuse to start when another running `s2-resource`/`s2-rm` already uses the same resource ID. The refused node logs an error naming the other node, shows a red `duplicate resource ID` status, and registers no D-Bus service, opens no WebSocket and handles no input. Likewise, only one transport connects per resource ID: a second `s2-websocket`, or `s2-resource` with a built-in transport, for the same ID refuses to connect. A refused node is only retried when it is deployed again. **If you have a flow with duplicates** (e.g. a copy-pasted `s2-resource` from an earlier version, two `s2-rm` + `s2-websocket` pairs sharing one `s2-rm-config`, or a subflow with an `s2-resource` placed more than once), one of them stops after upgrading: copy and paste that `s2-resource` (the copy gets a new ID) and delete the original, give the `s2-rm` its own `s2-rm-config`, or use `${NAME}` in a subflow - then deploy. An `s2-dbus` wired to a refused `s2-rm` still registers its D-Bus service, which never completes a handshake.
- **Behaviour change:** `s2-resource`, `s2-rm` and `s2-websocket` no longer generate a random resource ID at runtime when theirs is empty (for example from a blank subflow variable): that gave the CEM a new resource on every deploy. They refuse to start with a red `resource ID missing` status instead. The editor always fills in the ID now, so this only affects nodes that were hand-written or not opened since before this release: open the node (for `s2-rm`, its `s2-rm-config`), press Done, and deploy. A resource ID outside the S2 ID format (2-64 letters, digits, `-`, `_` or `:`) - possible before in `s2-rm-config`, which never validated it - is refused with `invalid resource ID`.

## [0.9.6]

### Fixed

- `s2-dbus`/`s2-resource`'s D-Bus transport now claims its DeviceInstance under `/Settings/Devices/s2_<nodeId>/ClassAndVrmInstance` instead of `/Settings/Devices/virtual_s2_<nodeId>/ClassAndVrmInstance`. `node-red-contrib-victron`'s virtual-device cleanup removes every `virtual_*` `ClassAndVrmInstance` setting whose service isn't on D-Bus, so disabling the flow holding the node (or stopping the Node-RED instance running it) let that cleanup delete the setting - after which the device could come back with a different DeviceInstance, breaking anything in the flow that referenced it. An existing `virtual_s2_<nodeId>` setting is migrated on startup, keeping its instance. The D-Bus service name (`com.victronenergy.<deviceType>.virtual_s2_<nodeId>`) is unchanged.

## [0.9.5]

### Fixed

- `dbus-native-victron` is now pinned to `^0.4.12` on the official npm registry, superseding the `[0.9.3]` stop-gap pin to a patched fork - the fork's fix (dropping the `abstract-socket` optional native addon) has landed in an official upstream release.

## [0.9.4]

### Fixed

- `s2-pebc`: the accumulated schedule's persisted file, flow-context snapshot, and output port 2's schedule dump now tag each element with the `instructionId` of the PEBC instruction that produced it, alongside the schedule's existing top-level `instructionId`. Previously, once elements from more than one instruction were accumulated together (they're cleared only when `power_constraints_id` changes, not per-instruction), that single top-level ID no longer reflected which instruction some of those elements actually came from. `InstructionStatus` dispatch itself already tracked this correctly internally and required no change.
- `s2-rm`'s session layer now strips `null`-valued fields from an incoming CEM message before schema validation, recursively, and treats them as absent instead of rejecting the message. Some CEM implementations serialize an absent optional field as explicit `null` (e.g. `diagnostic_label: null` on `ReceptionStatus`) rather than omitting the key, which no S2 schema actually accepts - this previously failed validation with a confusing type error. A `null` on a field that's genuinely required still fails validation, now via the `required` check instead of `type`. A warning is logged at most once per session per distinct (message type, field), instead of on every occurrence from a repeatedly non-compliant CEM.

## [0.9.3]

### Fixed

- `dbus-native-victron` (a runtime dependency behind `s2-dbus`/`s2-resource`'s D-Bus transport) pulled in `abstract-socket`, an optional native addon that npm compiles via `node-gyp` on every Linux install regardless of whether it's ever used - on memory-constrained GX devices this could exhaust available RAM during a palette-manager install and crash the device. `dbus-native-victron` is now pinned to a patched fork that drops `abstract-socket` (it's only needed for `unix:abstract=...` D-Bus addresses, which this package never uses) as a stop-gap until the fix lands in an official `dbus-native-victron` release.

## [0.9.2]

### Added

- `s2-pebc-config` gains an Advanced (JSON) mode, alongside its existing Friendly `Grid Fuse`/`Custom` picker - for a default `PEBC.PowerConstraints` range Friendly mode can't express: an asymmetric import/export limit (e.g. `minPower: -3000, maxPower: 6000`), or a commodity other than 3-phase-symmetric. Like `s2-ombc-config`'s Advanced mode, the JSON is validated against the real `PEBC.PowerConstraints` S2 schema as you type - Update is disabled and the specific problem is shown until it's fixed.

### Fixed

- `s2-ombc`/`s2-resource` (built-in OMBC): a CEM's persisted OMBC status is now cleared when that CEM selects a different control type (or `NOT_CONTROLABLE`) - reselecting OMBC afterward now seeds from the configured default status, or emits a `ModeRequest` if none is configured, instead of silently resending the stale mode from before the CEM switched away. A disconnect/reconnect with no intervening control-type switch is unaffected - the persisted status still survives that cycle as before.

### Changed

- **Breaking:** `s2-resource`'s "Auto-confirm mode-switch requests (OMBC.Instruction)" checkbox is now unchecked by default for newly created nodes (previously checked) - a flow that confirms based on real device state is more reliable than assuming an instructed mode switch succeeded, so that's now the recommended default. Existing deployed `s2-resource` nodes are unaffected (their configured value is already persisted explicitly); check the box yourself for a resource with no independent way to report its own hardware state back to the flow.

## [0.9.1]

### Fixed

- `s2-resource`: a `command: 'PowerMeasurement'` message whose native `values` isn't actually a non-empty array of `{ commodity_quantity, value }` entries (e.g. a bare number) is now rejected instead of being silently misinterpreted as the friendly `values` shape and written to D-Bus as a fabricated reading.
- `s2-resource` (`Transport: D-Bus`): a `topic: 'PowerMeasurement'` message on a node with a built-in OMBC control type, and any `command: 'PowerMeasurement'` message (native S2 values), now update the D-Bus measurement cache and its BusItems - previously they were relayed to the CEM only, silently skipping D-Bus exposure.
- `s2-resource` (`Transport: D-Bus`): the registered device's `CustomName` now reflects the node's own configured `Name` first, falling back to `RM Name` only when `Name` is blank - previously `RM Name` always took precedence, so a configured RM name showed up as the `CustomName` on D-Bus instead of the plain node name.

### Changed

- `s2-resource`'s and `s2-rm-config`'s "Not Controllable" checkboxes are relabeled "Include 'Not Controllable' in advertised control types", with a tooltip explaining that some CEMs select it as their initial/default state before switching to another control type - the old wording read like a toggle for whether the resource can be controlled at all, leading testers to uncheck it expecting the opposite effect.

## [0.9.0]

### Changed

- **Breaking:** Reverses the `[0.7.0]` change below - `NOT_CONTROLABLE` in `ResourceManagerDetails.available_control_types` is opt-out again, not forced. `s2-rm-config`'s and `s2-resource`'s control-types lists get their "Not Controllable" checkbox back (checked by default for newly created nodes), and `SetAvailableControlTypes`'s list form no longer re-adds `NOT_CONTROLABLE` if omitted - it now also accepts an `isControllable: true`/`false` shortcut for the common on/off case. When checked, `NOT_CONTROLABLE` always sorts first in the configured list (and its `NC` status-bar abbreviation always appears first too), regardless of the checkbox's own position in the list. **If you rely on the previous guarantee** (a flow deployed since `[0.7.0]`, with no "Not Controllable" checkbox to check because it didn't exist yet), open that node's `s2-rm-config`/`s2-resource` dialog and check "Not Controllable" before your next redeploy - there is no automatic migration, since a persisted config with `NOT_CONTROLABLE` omitted looks identical whether it was never checked or predates the checkbox entirely.

- `s2-ombc` and D-Bus-backed `s2-resource` now emit S2-aligned `commodityPower` and `values` payloads for symmetric, single-phase, and three-phase per-phase measurements. `ModeInstruction` payloads can be reused directly as `ModeConfirmation` or `PowerMeasurement`; `PowerMeasurement` accepts `commodityPower` as a fallback when `values` is absent.
- Power measurement input now supports phase-aware conversion and validation, including single-phase selection from three-phase arrays, equal distribution of a three-phase scalar, symmetric array summing, silent zero defaults for `null` and numeric `0` (an explicit `values: undefined` is rejected with a warning instead), and warnings for non-trivial conversions.
- Runtime control-type updates now validate control types before changing Resource Manager state. The `s2-resource` `ControlTypes` topic convenience path follows the deploy-time "Not Controllable" checkbox and rejects invalid uncontrollable states that would produce an empty S2 control-type list.
- `s2-resource`: complete `ModeInstruction` payloads passed back as `ModeConfirmation` now reach OMBC status handling instead of being interpreted as D-Bus measurements.
- Runtime control-type updates now reject malformed `isControllable` values, empty advertised control-type lists, and `NO_SELECTION` before changing Resource Manager state.

## [0.7.0]

### Fixed

- `s2-dbus`/`s2-resource` (`Transport: D-Bus`): a single-phase device no longer declares bogus `Ac/L1/Power`/`Ac/L3/Power` D-Bus properties for lines it doesn't have; `Ac/Power` is now always kept as the live sum of known per-phase readings; `3-phase symmetric` measurement now also populates per-phase D-Bus properties (evenly split for a scalar reading, written directly for a per-phase array).
- `s2-resource`'s Connection tab: alignment/layout fixes, `Transport` defaults to `D-Bus`, and the D-Bus config picker is labeled "Virtual Device"; Resource Manager tab fields (`Manufacturer`/`Model`/`Serial`/`Firmware`) are grouped under a "Device" heading, blank by default, and pre-fill from the node's own `Name`.
- `s2-dbus-config`: "3-phase symmetric" is only selectable when `Phases: 3`; `Power Meas.` defaults to "Per phase"; a newly added config node's `Name` pre-fills from the parent `s2-resource` node.
- Label text on `s2-resource`'s blue canvas/palette entries is now white, for readable contrast against the blue background (was black).
- `s2-resource`'s edit dialog no longer balloons to ~1000px wide or wraps its own tab bar onto two lines - it now settles at a stable ~540px across all three tabs.
- `s2-dbus`/`s2-resource`: `Ac/Power` now starts at `0` like the per-phase properties it aggregates, instead of staying at the generic `null`/"unknown" placeholder for a single-phase device.
- `s2-dbus-config`: rejecting an array `values` of the wrong length for `3-phase symmetric` now logs a warning, matching the existing per-phase rejection warnings (previously silently ignored).
- `s2-dbus-config`: changing `Phases` away from `3` while `Power Meas.: 3-phase symmetric` is selected now immediately updates the `Power Meas.` dropdown's own displayed value in the still-open dialog, instead of only after the next redeploy.
- `s2-resource`'s OMBC tab no longer silently discards a saved `systemDescription` it can't represent in Friendly mode (a genuine power range from before this release's modulation support, a blocked transition, a custom timer, or hand-edited JSON) - it now opens as editable raw JSON in a new Advanced (JSON) mode, the same escape hatch `s2-ombc-config` already had. **If you suspect this already happened to one of your `s2-resource` nodes** (opening and saving it silently replaced your configuration with a default "Standby/off" mode) **before this fix, that configuration cannot be recovered from within Node-RED** - check your flow's version control history or backups.
- `s2-dbus`/`s2-resource` (`Transport: D-Bus`): the registered device's `CustomName` (what the GX device list/VRM actually display, in preference to the generic `ProductName`) now reflects the node's own configured `Name` (`s2-resource`'s `RM Name` if set, otherwise falls back to `Virtual <deviceType>`) instead of always showing the generic "Virtual AC load"/"Virtual heat pump".
- `s2-dbus`/`s2-resource` (`Power Meas.: Per phase`, single-phase device): the raw D-Bus-key input `{ payload: { 'Ac/Power': ... } }` is now accepted as an alias for that device's one wired-phase key (e.g. `Ac/L2/Power`) - previously only the phase-specific key worked, silently rejecting the generic key the node's own help text already documented as valid. A multi-phase device still requires the phase-specific key(s), since `Ac/Power` alone would be ambiguous there.
- `s2-resource`'s canvas icon no longer bleeds to the node's edge - it's now inset a few px, matching the palette icon's proportions instead of stretching to fill its full 30x30 box.
- `s2-rm`'s `PEBC.PowerConstraints` no longer sends `valid_until: null` - the S2 schema requires that field to be a string or absent entirely, so a strict CEM could reject it; it's now simply omitted.

### Added

- `s2-rm`'s session layer now validates every outgoing and incoming S2 message against the real S2 JSON schema (vendored from [flexiblepower/s2-json](https://github.com/flexiblepower/s2-json)'s `v0.0.2-beta` tag, matching this repo's own `supported_protocol_versions`) - a malformed message is rejected with a clear diagnostic instead of only failing downstream on the CEM side. Two known upstream schema discrepancies (`available_control_types` capped at 5 items, `provides_power_measurement_types` requiring at least 1) are treated as advisory rather than blocking.
- `s2-ombc-config`'s Advanced (JSON) mode - and `s2-resource`'s embedded OMBC editor - now validates the entered `systemDescription` against the real `OMBC.SystemDescription` S2 schema as you type, disabling Update/Done and showing the specific problem until it's fixed.
- `s2-rm-config`/`s2-resource` gain a "Provides power measurement" checkbox on the Power Meas. field, checked by default for a newly added node, gating the existing 3-phase-symmetric/per-phase type selector.
- `s2-dbus`/`s2-resource`: a simpler `{ payload: { values: <number | number[]> } }` input shape for power measurement, alongside the existing raw D-Bus-key shape (`{ payload: { 'Ac/Power': 1500 } }`) - see [Sending power measurements over D-Bus](README.md#sending-power-measurements-over-d-bus).
- `s2-dbus-config`: "Auto-calculate energy" setting (on by default) - integrates power over time into `Ac/Energy/Forward` (and per-phase `Ac/L<n>/Energy/Forward`), the same approach node-red-contrib-victron's own virtual `acload`/`heatpump` devices use.
- `s2-ombc`/`s2-resource`'s `ModeInstruction` output payload gains a `values` field, in the same convenience shape `PowerMeasurement` input already accepts - feed it straight in to report back exactly the power you were just instructed to produce, with no shape conversion needed.
- `s2-ombc-config`'s (and `s2-resource`'s built-in OMBC) friendly operation-mode editor gains a per-mode "Support power modulation" option, for a mode whose power ranges between a "from" and "to" value (e.g. a continuously-modulating load) instead of a single fixed value - no longer requires switching to Advanced/JSON mode.
- `s2-rm`/`s2-resource` accept a new `SetAvailableControlTypes` command (`{ command: 'SetAvailableControlTypes', availableControlTypes: [...] }`, no `cemId`) that replaces the advertised control types at runtime and re-sends `ResourceManagerDetails` to every connected CEM, without redeploying - e.g. to make an OMBC resource controllable only during a time window.

### Changed

- Every node's palette/canvas display label drops the redundant "s2-" prefix (e.g. `s2-resource` shows as "resource") - internal type names (used in flow JSON) are unchanged, so existing flows are unaffected.
- `s2-resource` now shows with a blue background and white icon (`icons/s2-logo-white.svg`), instead of the white background/colored icon every other node uses, so it stands out as the recommended starting point.
- `s2-resource`'s inner tabs are labeled `Connection`/`RM`/`Control` (previously `Connection`/`Resource Manager`/`Control Type`), keeping the tab bar itself narrow.
- Lowered the minimum supported Node.js version from 24 to 18.14 - nothing in this package actually requires newer, and the stricter requirement was flagged by the [Flow Library scorecard](https://flows.nodered.org/node/node-red-contrib-s2/scorecard) as exceeding what the latest Node-RED release itself needs. CI now runs against Node 18/20/22/24.
- Removed the "Requirements" section from the README - `package.json`'s own `engines`/`node-red` fields (surfaced on the Flow Library page) are the authoritative source, so a separate prose copy can only drift out of sync.
- **Breaking:** `s2-dbus-config`'s `Phases` field no longer offers `2` - S2 has no commodity quantity for a genuinely 2-phase (split-phase) device, so relaying its measurement was never really correct. Existing configs with `Phases: 2` should be reconfigured to `1` or `3`.
- `s2-dbus`/`s2-resource` (`Power Meas.: Per phase`, `Phases: 3`): a scalar `values` input is now rejected (with a warning) instead of being broadcast to every phase - which single line a lone value belongs to was ambiguous.
- `s2-resource`'s Resource Manager tab no longer shows the `Resource ID` field - it's still generated once and persisted unchanged across redeploys, just not something the user needs to see or edit.
- `s2-ombc`/`s2-resource`: a `ModeConfirmation` (or legacy confirm) message may now include more than one of `id`/`index`/`label` at once, resolved by priority (`id` wins over `index`, which wins over `label`) instead of being rejected - so a previously-emitted `ModeInstruction` payload (which already carries all three, plus `factor`) can be wired straight back in as its own confirmation.
- **Every** `s2-rm`/`s2-resource` now always advertises `NOT_CONTROLABLE` in `ResourceManagerDetails.available_control_types`, regardless of configured/selected control types - a CEM can always choose not to control the resource. It's no longer offered as a checkbox (removed from both `s2-rm-config`'s and `s2-resource`'s control-types lists), since it's no longer a configurable option. Existing flows will advertise this additional value on their next redeploy.

## [0.4.1]

### Fixed

- `s2-resource`'s OMBC "Same value on all phases" checkbox now locks to the referenced D-Bus config's phase count.

## [0.4.0]

### Added

- `s2-dbus` node: Venus OS D-Bus transport for S2 - registers a `com.victronenergy.<deviceType>.virtual_s2_<nodeId>` D-Bus service exposing the S2-over-D-Bus session protocol, with the same message shapes `s2-websocket` uses so `s2-rm` needs no changes to use either transport. Also relays power measurement as real, readable D-Bus BusItem properties.
- `s2-dbus-config` node: configuration for `s2-dbus`'s D-Bus connection, device type, and power measurement type.
- `s2-resource` node: a composite node combining `s2-rm`'s session state machine, a built-in transport (`WebSocket`, `D-Bus`, or `External`), and a built-in control type (`OMBC` or `None`) behind one tabbed edit dialog - a minimal S2 flow now needs one node instead of wiring `s2-rm`, a transport node, and a control-type node together.

## [0.1.0]

### Added

- `s2-rm` node: S2 Resource Manager session handling (handshake, control type selection, instructions).
- `s2-rm-config` / `s2-cem-config` nodes for RM identity and CEM connection configuration.
- `s2-websocket` node: WebSocket transport to a CEM, with reconnect/backoff handling.
- Operation Mode Based Control (OMBC) and Power Envelope Based Control (PEBC) support.
- PowerMeasurement and PowerForecast forwarding.
- Multiple concurrent CEM sessions.
