# Qulo

A point of sale and table manager for billiard halls. Staff run **Sessions** on **Tables**, add **Orders**, and take **Payments**. Admins set the rules that price every **Bill**.

Use these words in code, events, the UI and docs. When a word under _Avoid_ shows up, replace it.

## Tenancy and people

**Venue**: One billiard hall, and the tenant in Qulo. All of its data is separate from every other **Venue**. A **Venue** is either real or a **Demo venue**. _Avoid_: Tenant (in the UI), workspace, store, outlet, branch

**User**: A person who signs in to Qulo with Google or a **Magic link**. A **User** can be a **Member** of a **Venue**. _Avoid_: Account, customer

**Member**: A **User** inside one **Venue**, with one **Role**. _Avoid_: Staff (fine in UI copy, not in code), employee

**Role**: What a **Member** may do in a **Venue**: **Admin** or **Cashier**. A **Venue** always keeps at least one **Admin**. _Avoid_: Permission level, kasir (in code)

**Admin**: A **Member** who can do everything in the **Venue**, including rates, the menu, staff, discounts and deleting the **Venue**. _Avoid_: Owner, manager

**Cashier**: A **Member** who runs **Sessions**, **Orders** and checkout, and sees today's report. _Avoid_: Kasir, operator

**Invite**: A pending offer for an email address to join a **Venue** with a **Role**. It ends when accepted, revoked or expired. _Avoid_: Invitation link (it is one, but name the thing)

**Auth session**: One signed-in browser of a **User**. Always write "auth session", never just "session", so it is never confused with a **Session** of play. _Avoid_: Login, token, session (alone)

**Magic link**: A single-use sign-in link sent by email. It expires after 15 minutes. _Avoid_: OTP, email login

**Demo venue**: A temporary **Venue** created for one visitor from seed data. It is deleted after 24 hours and cannot send email or **Invites**. _Avoid_: Sandbox, trial

## Tables and pricing

**Table**: One billiard table in a **Venue**. It has a number or name and one **Table type**. _Avoid_: Meja (in code), court, station

**Table type**: A group of **Tables** priced the same way, such as Regular or VIP. _Avoid_: Category, class, tier

**Rate rule**: The price per hour for a **Table type** during one **Time window**. _Avoid_: Tariff, price, tarif

**Time window**: Days of the week plus a local start and end time, such as "Monday to Friday, 10:00 to 18:00". Windows for one **Table type** never overlap and together cover the whole week. _Avoid_: Shift, slot, period

**Package**: A prepaid amount of play time for a **Table type**, with a fixed price, such as "2 hours for Rp50,000". _Avoid_: Paket (in code), bundle, voucher

**Rounding step**: The number of minutes that billable time rounds up to: 1, 5, 10 or 15. Set per **Venue**. _Avoid_: Increment, granularity

**Minimum charge**: The least a **Session**'s table time can cost. Set per **Venue**. _Avoid_: Minimum fee, floor

## Play

**Session**: One stretch of play by one group, from start to stop. A **Session** is either **Open** or **Package**. It has one or more **Segments**. _Avoid_: Game, booking, play, rental

**Open session**: A **Session** that starts now and is priced when it stops. _Avoid_: Pay-as-you-go, regular session

**Package session**: A **Session** that starts with a **Package**. Time played past the **Package** is priced by **Rate rules**. _Avoid_: Prepaid session, timed session

**Segment**: The part of a **Session** played on one **Table**. Moving a **Session** to another **Table** ends one **Segment** and starts the next. _Avoid_: Leg, part, period

**Table status**: What the board shows for a **Table**, derived from data and never stored: Free, Playing, Time's up, plus the **Reserved** flag. _Avoid_: State (alone), Done

**Reserved**: A manual flag on a **Table**, with an optional note. It has no countdown. Starting a **Session** on the **Table** clears it. _Avoid_: Booking, hold

**Board**: The live grid of every **Table** and its **Table status**. _Avoid_: Dashboard, floor map

## Food, drinks and money

**Menu item**: Something sold besides table time, with a category, a price and an "available" toggle. _Avoid_: Product, SKU, F&B (in code)

**Order**: One **Menu item** with a quantity and an optional note, added to a **Session**. The price is copied when the **Order** is added. A voided **Order** stays on record but is not billed. _Avoid_: Line item, cart item

**Bill**: What a **Session** owes: table time per **Segment**, **Orders**, discount, service charge and tax, as **Lines**. A stopped, unpaid **Session** is "awaiting payment". _Avoid_: Invoice, check, tab

**Line**: One row of a **Bill**. _Avoid_: Item, entry

**Payment**: How a **Bill** was settled: Cash, QRIS or e-wallet. Qulo records it by hand and never moves money. _Avoid_: Transaction, charge

**Receipt**: A frozen copy of a paid **Bill**, shown at a link that is hard to guess. _Avoid_: Invoice, nota (in code)

**Business day**: The day a sale counts toward, based on the **Venue**'s cutoff time (06:00 by default). Anything before the cutoff belongs to the previous day, so a **Bill** paid at 02:00 on Saturday counts toward Friday. _Avoid_: Date, calendar day

## Events

**Command**: A request to change a **Venue**, such as "start a session on Table 3". The **Venue**'s Durable Object handles **Commands** one at a time. _Avoid_: Action, mutation

**Event**: A fact that already happened in a **Venue**, such as `SessionStarted.v1`. **Events** never change once written. _Avoid_: Message (that is the queue envelope), log

**Handler**: Code that reacts to **Events** from the queue, such as the reports **Handler**. Every **Handler** must give the same result when it sees the same **Event** twice. _Avoid_: Listener, subscriber, worker

**Read model**: Data in D1 built by a **Handler** from **Events**, such as daily revenue. It can lag a few seconds behind. _Avoid_: Projection (fine in docs about the pattern), view, cache
