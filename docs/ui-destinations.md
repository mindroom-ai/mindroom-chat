# In-app destinations

Use `[label](mindroom://ui/settings/appearance?setting=messageSpacing)` to link to UI from a message.
A link opens only after someone follows it, while a trusted live agent request can also open the same destination immediately.
A web address can use `/ui/settings/appearance?setting=messageSpacing` under the app's own base path.

When adding a page or surface, bind its opening action to `useOpenDestination()` rather than adding another modal writer or route builder.
Settings pages and tiles are already discovered from the Settings registries.
Reuse the route path constant for static pages and declare room panels and actions with a `DestinationBinding`.
Classify surfaces that would mutate state, expose credentials, start authorization, or depend on transient state as non-navigable.
Following a destination must never activate a control, including a control inside a revealed setting tile.

Static plugin pages register under `page/plugin/<pluginId>[/<path>]` unless they opt out with `navigable: false`.
Panels register under `room/panel/plugin/<pluginId>/<panelId>` when they have a header placement or explicitly opt in with `navigable: true`.
A client only opens these destinations when the contributing plugin is enabled.

Room panel requests share `pendingRoomDestinationAtom` with other room destinations.
A request naming a conversation waits for that thread or room timeline to show before panel arbitration, so the conversation left behind keeps its own panel.
Workflow and Sub-agents jobs can bring their own thread into view, except in Classic where the room timeline lists every thread's jobs.
See [remembered panels](client-plugins.md#remembered-panels) for how destination presentations and local actions affect the saved choice.

Add a one-line description for each new page or surface and a guide for each new everyday feature in `src/app/destinations/agentGuides.ts`.
Use `t(...)` for button names and other UI labels so they match the app.
Assign each guide to one group from `agentGuideGroups`, which lists the groups in editorial order.
Keep group summaries short and use them to distinguish actions that sound alike.
The menu coverage test requires a guide or an explicit reason in `menuGuideExclusions.ts` for each menu action it finds.
It checks labels on `MenuEntry`, `MenuSwitchEntry`, `MenuDialogItem`, `ComposerRadioMenuEntry`, `MenuRadioItem`, and `CollapsibleMenuChoices`, plus known action producers and built-in slash commands.
For raw `MenuItem` and `ChipMenuItem` rows, it checks direct `t('literal')` calls in attributes and children, not text passed through a variable.
It cannot catch buttons outside these menu components, moved buttons, wrong instructions or conditions, or a new action that reuses a covered label.
Follow each action to the control that finishes it: a button that only opens a form or confirmation is not the last step, and an item hidden by default needs the way to show it.
For actions that move between the header, toolbar, and menu, describe where to look and when the action is available.

After changing the declarations, guides, or their English labels, run `node scripts/export-ui-destinations-catalog.mjs` and commit the generated snapshot with the change.
Use `node scripts/export-ui-destinations-catalog.mjs --check` to check freshness and `--out <path>` to publish a copy for the backend package.
The public catalog contains declarations and plugin patterns, never the enabled plugins, servers, or settings of an installation.
