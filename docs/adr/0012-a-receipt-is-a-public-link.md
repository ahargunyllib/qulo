# A Receipt is a public link

A customer wants a copy of what they paid, and most halls have no receipt printer. The owner decided on 12 December 2026 that a **Receipt** is a public link: anyone with it reads the **Receipt** without signing in, the link never expires, and the **Receipt** is erased when its **Venue** is deleted.

- **The token.** The link ends in a token of 128 random bits, made when the **Bill** closes and kept on the **Bill**. Nobody can guess it or work it out from the **Bill**, and the same **Bill** always has the same one.
- **What it shows.** Only its own **Bill**: the **Venue**'s **Receipt** details as they were when it closed, the paid **Lines**, the **Payments**, and what happened after. It names no **Member**, carries no ids, and leaves out the customer's name on a **Balance owed** and every reason, because whoever holds the link may not be the customer.
- **A miss.** An unknown token, one whose **Receipt** hasn't arrived and one whose **Venue** was deleted all answer the same 404, so the answer says nothing about which tokens exist.
- **No expiry.** A customer may need the **Receipt** months later, for a refund or an expense claim. The token is the only key.

**Revisit when:** a **Venue** asks to revoke a link, or a **Receipt** must name the customer.

## Considered Options

- **Signing in to read a Receipt.** Customers have no account, and a **Receipt** must open on a phone in a few seconds at the counter.
- **A token worked out from the Bill's id with a secret key.** It needs no column, but rotating the key would break every link, and the **Handler** would need the key. A random token kept on the **Bill** has neither problem.
- **A link that expires.** It saves nothing on D1, which keeps the row either way, and breaks the expense claim a month later.
- **A short code a person can type.** It is easy to guess. The QR code and the link carry the long token instead.

## Consequences

- `BillPaid.v2` carries the token and the **Receipt**, so the `receipts` **Handler** builds it from the **Event** alone. A **Bill** paid before `BillPaid.v2` has no **Receipt**.
- Anyone the customer forwards the link to sees the **Receipt**. That is why it leaves out names and reasons.
- The page asks search engines not to index it and sends no referrer, so the token doesn't leak through a link on it.
- Until the `cleanup` **Handler** erases a deleted **Venue**'s **Receipts** (#104), reading one checks that the **Venue** still exists, so each answers 404 as soon as it is deleted.
- See [Receipts](../architecture.md#receipts).
