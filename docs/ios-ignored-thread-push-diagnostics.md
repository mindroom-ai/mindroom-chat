# Diagnosing iOS pushes for ignored threads (#1776)

The report describes a native iPhone banner from an ignored thread, but does not establish the iOS version, the effective push format, or whether the reply directly mentioned the recipient.
This procedure is for a separately approved run with synthetic rooms and accounts only; the parser tests do not run the iOS extension, register a pusher, or send to APNs.

## Background iPhone comparison

1. Record the iOS version and MindRoom build, the homeserver version, and the effective pusher format (`full` or `event_id_only`) for the receiving installation, not just the app config or the appearance of its banners.
   A saved Cloudflare Access policy can override the configured format, as described in [iOS push configuration](configuration.md#push-notifications-ios-app).
2. Use a normal test room with two members and two threads, A and B, and confirm ordinary replies can raise banners with room notifications enabled before ignoring anything.
   Record the room notification mode and hold it constant; a mentions-only room would hide a failure here.
3. Ignore A as the recipient, confirm its Ignore state has synced, and background the app without reading the replies on another device.
   Run one row at a time and record whether a **native system banner** appeared, not an unread badge, a chime, or an Activity entry.
   Re-establish the starting state for each row because a direct mention can wake an ignored thread.
4. Repeat each comparison in an unencrypted room and an encrypted room under each effective format that the test environment already supports.
   Record untested combinations as such rather than switching policy or assuming the configured format took effect.

| Send from the other member                                                    | Desktop reference / diagnostic control                                                                                                                                 |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary reply in ignored A, no mention                                       | Suppressed on desktop even if a push rule sets `highlight`.                                                                                                            |
| Ordinary reply in unignored B in the same room                                | Still notifies when the room's rules allow it.                                                                                                                         |
| Reply in ignored A with the recipient in `m.mentions.user_ids`                | A waking direct mention still notifies.                                                                                                                                |
| Ordinary reply in A after manually choosing Stop ignoring                     | Still notifies when the room's rules allow it.                                                                                                                         |
| Edit an already sent reply in A; separately try a synthetic stream completion | Record the initial reply and edit independently; a standard edit can already be excluded by push rules, while Chat can announce the edit that finishes an agent reply. |

Use a neutral body for ordinary replies, with no user names, mention pills, or configured keywords, and verify the direct-mention row actually sets `m.mentions.user_ids`.
Only a confirmed banner for a plain, non-mention reply in A with passing controls establishes the reported mismatch.

## What can be compared before APNs

Separately from the iPhone trial, use a disposable homeserver and a test push gateway that stops at Matrix `/_matrix/push/v1/notify` and never forwards requests.
For each synthetic event, compare the stored wire event, whether the homeserver emitted a push, and which fields reached the gateway for each format.
Record field presence and classifications, not raw payloads, push keys, or message bodies.

| Boundary                          | What is available to distinguish the cases                                                                                                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plaintext reply at the homeserver | `m.relates_to` with `rel_type: m.thread` gives the root, and `m.mentions.user_ids` can identify the direct mention.                                                                     |
| Encrypted reply at the homeserver | A clear `m.thread` relation can identify the root, but the mention list and body are inside the ciphertext; absent clear mention metadata does not mean no mention.                     |
| Edit at the homeserver            | The outer `m.replace` relation gives the edited event ID, not the root; root attribution requires resolving the original reply, and encrypted replacement content still hides mentions. |
| Homeserver to test gateway        | `full` requests event content but does not decrypt it; `event_id_only` omits event content even when the homeserver could read it.                                                      |
| Gateway to iOS extension          | The Swift parser reads delivery and display fields, not thread roots or mentions; `mindroom_plain` means gateway-formatted, not plaintext or a particular pusher format.                |

Check actual emitted fields rather than assuming that what the homeserver can read is forwarded to the gateway or extension.
A `highlight` tweak can come from a keyword and cannot substitute for a direct-mention check.
The desktop notification listener has access to synced ignore state and, for encrypted rooms, decrypted events; the iOS extension groups by room and enriches from local shared account/avatar data without fetching events.
Treat missing or ambiguous metadata as unknown, not permission to suppress, and do not add an entitlement, gateway policy change, or network access to the extension based on these fixtures.
