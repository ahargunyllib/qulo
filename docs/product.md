# Product

Qulo is a point of sale and table manager for billiard halls. It is a free, multi-tenant SaaS: anyone can sign up, create a venue and run it on Qulo. It is also a portfolio project, so the demo matters as much as the product.

This document replaces the original Indonesian PRD (in git history before 11 December 2026). Words in bold are defined in the [glossary](../GLOSSARY.md).

## The problem

Small billiard halls in Indonesia often track tables with a notebook, a wall clock and a calculator. That breaks in predictable ways:

- staff forget when a table started, or write it down wrong
- day and night rates make the math slow and easy to get wrong at checkout
- moving a group to a VIP table means working out two prices by hand
- food and drinks live on a separate slip and get lost
- at the end of the night, nobody knows the real revenue per table

General POS apps handle food and drinks well but don't understand time-priced tables. Billiard-specific tools exist but are often paid, desktop-only or tied to hardware.

## Who it is for

- **Cashiers** at small and medium billiard halls, working on a 10 to 11 inch tablet, often in a dim room, often with two or more cashiers on separate tablets.
- **Admins**: owners or managers who set up tables, rates, the menu and staff, and read the reports.
- **Reviewers** of this portfolio: they will spend about a minute, mostly in the demo.

Defaults fit Indonesian venues: prices in rupiah, the Asia/Jakarta time zone, and Cash, QRIS and e-wallet payments. The UI and docs are in English.

## What it does

### Sign up and set up

- Sign in with Google or a magic link. There are no passwords.
- Create a **Venue**. The creator becomes its **Admin**.
- Invite staff by email as **Admins** or **Cashiers**. They accept by signing in.
- Set up **Table types**, **Tables**, **Rate rules**, **Packages**, the **Rounding step**, the **Minimum charge**, tax, service charge and the **Business day** cutoff.
- Set up **Menu items** in categories.

### Run the floor

- The **Board** shows every **Table** live on every tablet: Free, Playing, Time's up, and Reserved.
- Start an **Open session** or a **Package session** on a free **Table**.
- Move a **Session** to another **Table**. Each **Segment** is priced by its own **Table type**.
- Mark a **Table** as Reserved, with an optional note such as "Budi, 20:00".
- A **Package session** shows "Time's up" when its time runs out. Qulo never stops a **Session** by itself. A person decides.

### Sell food and drinks

- Add **Orders** to a running **Session**, with a quantity and a note.
- Void an **Order** while its **Session** is still unpaid.
- Mark a **Menu item** as unavailable when it sells out.

### Check out

- Stop the **Session** and see the **Bill**: one **Line** per **Segment**, the **Orders**, then discount, service charge and tax.
- **Admins** can add a discount, as a percentage or an amount, with a reason.
- Record the **Payment** method. Qulo records it by hand and never moves money.
- Show the **Receipt** as a link and a QR code. Print it from the browser.

### Reports

- Revenue per **Business day**, split into table time and food and drinks.
- Table usage: hours played and **Sessions** per **Table**.
- Best-selling **Menu items**.
- **Cashiers** see today. **Admins** see any range.

### Leave

- An **Admin** can delete the **Venue**. All of its data is erased.
- A **User** can delete their account.

### Try the demo

- "Try the demo" on the landing page creates a **Demo venue** from seed data with no sign-up: tables, rates, a menu, live **Sessions** and two weeks of past sales.
- The visitor is its **Admin**. The **Demo venue** is deleted after 24 hours.

## How pricing works

1. A **Session** has one or more **Segments**. Each **Segment** has a **Table**, a start and an end.
2. Each **Segment** is split wherever a **Time window** of its **Table type** begins or ends, in the **Venue**'s local time. Each piece is priced at its **Rate rule**.
3. For a **Package session**, the first part of the time is covered by the **Package** price. Time played after the **Package** ends is priced by step 2.
4. Billable time for the whole **Session** rounds up to the **Rounding step**. For a **Package session**, only the time after the **Package** counts. The extra minutes are priced at the rate of the last piece.
5. If table time costs less than the **Minimum charge**, the **Minimum charge** applies.
6. **Orders** are added at the prices copied when they were ordered.
7. The discount applies next, then the service charge, then tax on the total after service. Each one is a separate **Line**.

All amounts are whole rupiah. Each step rounds to the nearest rupiah, and halves round up.

### Example

Regular tables cost Rp30,000 an hour from 10:00 to 18:00 and Rp40,000 an hour the rest of the day. A group plays from 17:30 to 18:47. The **Rounding step** is 15 minutes.

- 17:30 to 18:00 is 30 minutes at Rp30,000 an hour, which is Rp15,000.
- 18:00 to 18:47 is 47 minutes. Rounding the whole **Session** from 77 to 90 minutes adds 13 minutes to this last piece, so it is billed as 60 minutes at Rp40,000 an hour, which is Rp40,000.
- Table time is Rp55,000.

## Principles

- **The board is the truth.** Every tablet sees the same **Board** within a second. Two cashiers can never start the same **Table**.
- **Time comes from the server.** Timestamps come from the server clock, never the tablet.
- **Nothing silently changes money.** Paid **Bills** never change. Every change to a **Session** is recorded as an **Event** with who did it.
- **Fast on a cheap tablet.** Large touch targets, a dark theme that works in a dim hall, and numbers that line up.
- **Free means free.** No plans, no limits beyond what the free infrastructure allows, and no ads.

## Non-goals for now

- Paid plans or billing for Qulo itself.
- More than one **Venue** per account, or chains and franchises.
- Payment gateways, card terminals or moving any money.
- Hardware: receipt printer drivers, cash drawers or table light relays. Browser printing works with printers that support it.
- Inventory, stock counts, recipes or item modifiers.
- Split bills.
- Working offline. When the connection drops, Qulo shows a banner and blocks changes until it comes back.
- Online booking by customers.
- An Indonesian translation of the UI. It can come later if a real venue asks.
- Shared-tablet PIN switching between cashiers. Each **Member** signs in with their own account.

## Success for v1

- A reviewer clicks "Try the demo" and is starting a **Session** on the **Board** within 10 seconds.
- A real venue can run a full night on Qulo: tables, food and drinks, checkout and the next morning's report.
- Qulo runs on the Cloudflare Workers Free plan with room to spare.
