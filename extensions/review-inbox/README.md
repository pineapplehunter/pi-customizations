# Review inbox

Ask Pi to use the **browser review inbox** for an asynchronous grill-me round or
for reviewing several items. Pi adds one card per `review_request` call and
shares the inbox link. Open it while Pi is still running; the agent doesn't
need to wait or poll. `review_list` retrieves saved cards and opens the browser
inbox again if any are still unanswered.

A card can have Markdown context, single-select choices (including labels such
as **Approve** and **Request changes**), and local PNG, JPEG, or WebP attachments.
Pick a choice, write your own answer, or do both, then select **Done**. Pi wakes
up or receives the answer at its next steering point. You can add comments to
answered cards while any card remains unanswered. Saving the final answer shuts
down the server. You can leave the browser tab open: it reconnects automatically
when the server starts for the next review. The **Theme** menu lets you choose
System, Light, or Dark.

Pi can call `review_update` with a `card_id`, Markdown `body`, and optional
`options` to ask a follow-up on the same card. Rounds appear oldest first, each
with its own replies. Only the newest round accepts input, and choices are
never inherited. A replaced unanswered round is marked **Superseded**.

Pi can call `review_retract` with a card's `card_id`, even after you answer it.
The card is marked **Retracted** and moves to **Resolved**. Existing replies
stay in place. While the inbox is open, you can add a text comment that notifies
Pi without reopening the card. If no cards need a response, the server stops.

The inbox is private to the current Pi conversation and survives restarts
under `/tmp/pi-review-<uid>/` until the OS cleans it up. Use one Pi process per
conversation. `/review-clear` confirms before deleting that conversation's
cards, replies, and copied images. It doesn't alter the chat transcript.

The server runs inside Pi and has no login or access token. Use the URL Pi
returns. In ordinary Pi it listens only on IPv4 localhost. In the NixOS
network sandbox, top-level Pi publishes the inbox through its networking
broker on a host-only `127.77.x.y` address and removes the forward when the
inbox stops. Subagents cannot publish their own inbox.

The conversation keeps the same port across server stops, inbox clears, and
Pi restarts while its `/tmp` state exists. A new sandbox can have a different
IP, so use the newly reported URL after restarting Pi. If another process
takes the port, free it and try again. For a remote Pi session, forward the
returned address and port, then open the same URL in your local browser
(use `127.0.0.1` for the unsandboxed localhost URL):

```sh
ssh -N -L IP:PORT:IP:PORT HOST
```

Run `pi-update --local /path/to/pi-customizations` and restart Pi. The updater
installs the server's Node dependencies with `npm ci` in the managed checkout.
No separate setup is needed.

The browser loads Tailwind from jsDelivr. The inbox and replies still work
without CDN access, but the page is unstyled. The extension does not bundle
or build third-party assets. For development and tests in the checkout, run
`npm ci --ignore-scripts`.
