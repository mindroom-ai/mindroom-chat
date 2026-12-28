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
Opening or dismissing a destination presentation does not change the conversation's saved plugin panel.
Presenting the panel already shown keeps its ownership, so dismissing a locally opened panel still clears the saved choice.
A later local opening replaces or clears the saved choice even if the presentation already hid that plugin panel.

After changing the declarations or their English labels, run `node scripts/export-ui-destinations-catalog.mjs` and commit the generated snapshot with the change.
Use `node scripts/export-ui-destinations-catalog.mjs --check` to check freshness and `--out <path>` to publish a copy for the backend package.
The public catalog contains declarations and plugin patterns, never the enabled plugins, servers, or settings of an installation.
