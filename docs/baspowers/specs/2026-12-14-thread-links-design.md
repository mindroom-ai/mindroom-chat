# Linked conversations in Matrix threads

The thread banner links to connected conversations, not to a copied transcript. Group evidence by the other room and root. Put deliberate connections (starts, sends, forks and manual links) above references, and offer each distinct anchor in both directions. Keep the fork presentation and mark starts and sends on their own message rows. Use the existing thread route and event highlight so these jumps have the same Back behavior as other thread hops.

Matrix is authoritative. Read v1 origins from original messages, references from effective text, and manual links from two non-state `m.reference` halves with the same sender and random ID. An unlink at either participant suppresses that ID without affecting other evidence. Cross-room origin halves likewise carry no foreign IDs. Nothing here changes send routing, agent attribution, inherited context or access.

One projection per signed-in Matrix client ingests live SDK events, existing history and bounded cache pages. Resolve both roots and evidence against known readable events in joined rooms before showing anything; drop room data on leave. Decrypted projection data stays in memory. Indexing is progressive: not finding a link says nothing about history the client has not seen.
