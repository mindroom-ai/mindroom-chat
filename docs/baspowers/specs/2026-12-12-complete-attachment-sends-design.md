# Group only complete versioned attachment sends

One composer Send with files should read as one message when Chat has every part. Keep the
upload-first Matrix transport and the existing submission `id` and dynamic `more` contract with
MindRoom. Add `version: 2`, a zero-based `index`, `total`, and `role` (`attachment` or `caption`)
for multipart sends. Number the original selection once, with any caption last. A removed or
failed file does not shrink the plan. Plain text does not gain a marker.

Only project complete, confirmed, renderable sets from the events already loaded. Require one
distinct, intact event per slot, a consistent total, matching room, sender and submission ID,
and matching Matrix relation scope. The first upload can be the real root of the other parts;
otherwise the parts must be peers in an existing thread or in Classic. Use original (or decrypted
original) metadata, not replacement content. Leave legacy, partial and invalid sets alone. Do
not fetch extra events, reconstruct retry splits, or change persistence or pagination.

Use one ordinary row at the first upload, with the optional caption displayed before the ordered
files. Reply and react to that anchor; edit the caption and open, download or link individual
files. Keep independent replies and explicitly targeted member events accessible. Counts exclude
only member events that can be accounted for by a complete loaded set. Native counts and a
filename preview are fine while the rest of the set has not loaded.
