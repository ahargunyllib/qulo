# Qulo

A point of sale and table manager for billiard halls. Staff run **Sessions** on **Tables**, add **Orders**, and take **Payments**. Each **Venue** sets its own rules, through **Venue settings**, and those rules price every **Bill**.

Use these words in code, events, the UI and docs. When a word under _Avoid_ shows up, replace it.

## Tenancy and people

**Venue**: One billiard hall, and the tenant in Qulo. All of its data is separate from every other **Venue**. A **Venue** is either real or a **Demo venue**. _Avoid_: Tenant (in the UI), workspace, store, outlet, branch

**User**: A person who signs in to Qulo with Google or a **Magic link**. A **User** can be a **Member** of a **Venue**. A **User** can delete their account: they leave every **Venue**, and their email and name are erased. _Avoid_: Account (as a name for the person; "delete your account" is fine), customer

**Member**: A **User** inside one **Venue**, with one **Role**. _Avoid_: Staff (fine in UI copy, not in code), employee

**Role**: A named set of **Permissions** in one **Venue**, such as Cashier or Floor lead. Every **Member** has exactly one **Role**. Each **Venue** makes its own **Roles**, except the **Owner**. _Avoid_: Permission level, group, kasir (in code)

**Permission**: One kind of thing a **Role** allows, such as "start a Session", "apply a discount" or "override a Session's times". _Avoid_: Right, capability, scope, access

**Owner**: The one built-in **Role**. It holds every **Permission** and can't be edited. A **Venue** always has exactly one **Owner**, at first the **User** who created it, and the **Owner** can hand the **Role** to another **Member**. Only the **Owner** can delete the **Venue**. _Avoid_: Super admin, founder

**Admin**: A starter **Role** that every new **Venue** gets, with every **Permission** an **Owner** can grant. The **Venue** can edit or delete it like any other **Role**. _Avoid_: Manager

**Cashier**: A starter **Role** that every new **Venue** gets, for running **Sessions**, **Orders** and checkout and seeing today's report. The **Venue** can edit or delete it. _Avoid_: Kasir, operator

**Invite**: A pending offer for an email address to join a **Venue** with a **Role**. It ends when accepted, revoked or expired. _Avoid_: Invitation link (it is one, but name the thing)

**Auth session**: One signed-in browser of a **User**. Always write "auth session", never just "session", so it is never confused with a **Session** of play. _Avoid_: Login, token, session (alone)

**Magic link**: A single-use sign-in link sent by email. It expires after 15 minutes. _Avoid_: OTP, email login

**Venue setting**: A business rule that one **Venue** chooses for itself, such as its time zone, its **Rounding step**, or whether the **Minimum charge** applies to **Package sessions**. A new **Venue** answers each one during setup. _Avoid_: Config, preference, option

**Demo venue**: A temporary **Venue** created for one visitor from seed data. It is deleted after 24 hours and cannot send email or **Invites**. _Avoid_: Sandbox, trial

## Tables and pricing

**Table**: One billiard table in a **Venue**. It has a number or name and one **Table type**. Removing a **Table** archives it: the **Board** hides it, and past **Sessions** still name it. _Avoid_: Meja (in code), court, station

**Table type**: A group of **Tables** priced the same way, such as Regular or VIP. Removing one archives it, like a **Table**. _Avoid_: Category, class, tier

**Rate rule**: The price per hour for a **Table type** during one **Time window**. _Avoid_: Tariff, price, tarif

**Time window**: Days of the week plus a local start and end time, such as "Monday to Friday, 10:00 to 18:00". Windows for one **Table type** never overlap and together cover the whole week. _Avoid_: Shift, slot, period

**Special date**: One calendar date, such as a public holiday, with its own **Time windows** for a **Table type**. On that date they replace the weekly **Time windows**. _Avoid_: Holiday (it may not be one), exception

**Package**: A prepaid amount of play time for a **Table type**, with a fixed price, such as "2 hours for Rp50,000". A **Package session** copies its **Package** when it starts, so editing or archiving a **Package** never changes a **Session** that already started. Archiving hides it for new **Sessions**. _Avoid_: Paket (in code), bundle, voucher, retire (say archive)

**Rounding step**: The number of minutes that billable time rounds to. It is a **Venue setting**. _Avoid_: Increment, granularity

**Minimum charge**: The least a **Session**'s table time can cost. It is a **Venue setting**. _Avoid_: Minimum fee, floor

## Play

**Session**: One stretch of play by one group, from start to stop. A **Session** is either **Open** or **Package**. It has one or more **Segments**. _Avoid_: Game, booking, play, rental

**Open session**: A **Session** that starts now and is priced when it stops. _Avoid_: Pay-as-you-go, regular session

**Package session**: A **Session** that starts with a **Package**. Time played past the **Package** is priced as its **Venue setting** says: by **Rate rules**, or at the **Package**'s own hourly rate. _Avoid_: Prepaid session, timed session

**Segment**: The part of a **Session** played on one **Table**. Moving a **Session** to another **Table** ends one **Segment** and starts the next. _Avoid_: Leg, part, period

**Table status**: What the board shows for a **Table**, derived from data and never stored: Free, Playing, Time's up, plus the **Reserved** flag. _Avoid_: State (alone), Done

**Reserved**: A manual flag on a **Table**, with an optional note. It has no countdown. Starting a **Session** on the **Table** clears it. _Avoid_: Booking, hold

**Board**: The live grid of every **Table** and its **Table status**. _Avoid_: Dashboard, floor map

## Food, drinks and money

**Menu item**: Something sold besides table time, with one **Menu category**, a price and an "available" toggle. One that isn't available is "sold out" until it is marked available again. An **Order** copies its price, so a new price never changes an **Order**. Archiving takes it off the Menu, and past **Orders** still name it. _Avoid_: Product, SKU, F&B (in code), unavailable (say sold out in the UI)

**Menu category**: A named group of **Menu items**, such as Drinks or Food. Each **Venue** keeps its own list, in its own order. One with active **Menu items** can't be archived. _Avoid_: Category (alone, in code), section, Table type (that groups **Tables**)

**Order**: One **Menu item** with a quantity and an optional note, added to a **Bill**: a **Session**'s, or a **Counter sale**. The name and price are copied when the **Order** is added, and an **Override** can change the price and quantity later. A voided **Order** stays on record, struck through with its reason, but is not billed. _Avoid_: Line item, cart item

**Counter sale**: A **Bill** with **Orders** and no **Table** or **Session**, for food and drinks bought at the counter, such as a drink for someone watching. It has an optional label, such as "Bar, Budi", and waits in "Awaiting payment" until it is paid. Table time and the **Minimum charge** never apply to it. One that owes nothing, with no **Orders** or only voided ones, can be cancelled. _Avoid_: Walk-in order, takeaway, tab

**Bill**: What a **Session** or a **Counter sale** owes: table time per **Segment**, **Orders**, discount, service charge, tax and total rounding, as **Lines**. Every **Session** has exactly one **Bill**, opened when it starts. A **Counter sale** is a **Bill** with no **Session**, so it has no table time. A stopped, unpaid **Session** is "awaiting payment". While a **Session** plays, its **Bill** is an estimate up to now. Once it stops, its table time is the one priced at the stop, and the rest follows the **Venue settings** until it is paid. Paying it closes it: its **Payments** add up to the total, or the rest is a **Balance owed** or a **Write-off**. A closed **Bill** keeps its **Lines** as they were paid, counts toward the **Business day** it closed on, and changes only through **Corrections**. _Avoid_: Invoice, check, tab

**Line**: One row of a **Bill**. _Avoid_: Item, entry

**Discount**: An amount taken off a **Bill**'s subtotal, given as a percentage or an amount, with a reason, by a **Member** whose **Role** allows it. A **Bill** has at most one, which can change or come off until it is paid. An amount never takes off more than the subtotal. _Avoid_: Promo, markdown, voucher, rebate

**Payment**: One amount received for a **Bill**, or later for its **Balance owed**, with its **Payment method**. A **Bill** can have several **Payments**. A **Payment** copies its method's name when it is recorded. Qulo records them by hand and never moves money. _Avoid_: Transaction, charge

**Payment method**: A way to pay that a **Venue** accepts, such as Cash, QRIS or an e-wallet. Each **Venue** keeps its own list. _Avoid_: Payment type, channel

**Balance owed**: The part of a **Bill** that a customer didn't pay, kept under the customer's name, with an optional note, until someone pays it. A **Bill** with a **Balance owed** counts as closed. Collecting it later records a **Payment** for it, in full or in part, on the **Business day** it is paid, shown as "collected", not as a new sale. What is left can be given up as a **Write-off**. Either way the paid **Bill** never changes: the collections add to its history. _Avoid_: Debt, kasbon (in code), credit, repayment

**Write-off**: An amount of a **Bill** that the **Venue** gives up, with a reason: the rest when it closes, or what is left of a **Balance owed** later. _Avoid_: Bad debt, loss

**Tip**: Money paid above a **Bill** that the customer leaves for the **Venue** instead of taking change. The **Member** who closes the **Bill** picks change or a **Tip**, whatever the **Payment method**. _Avoid_: Gratuity, overpayment (that is either change or a **Tip**)

**Override**: A change, with a reason, to something Qulo recorded or worked out, such as a **Session**'s start time or a **Line**'s amount. Only a **Member** whose **Role** has the matching **Permission** can make one. The recorded value stays: the one in force after an **Override** is the effective one, such as a **Session**'s effective start. Fixing a **Session**'s times prices its table time again and drops the **Overrides** of its **Lines**. After the **Bill** is paid, a fix is a **Correction**. _Avoid_: Manual edit, adjustment, hack

**Correction**: A change to a paid **Bill**, added after its paid **Lines** with a reason: a refund, an extra **Payment**, a change of **Payment method**, or a price fix. The **Lines** and **Payments** that were paid never change. A refund can't make the **Bill** pay out more than it took in. _Avoid_: Amendment, revision, edit, adjustment

**Receipt**: A copy of a paid **Bill** for its customer, frozen when it closed, with each later collection, **Write-off** and **Correction** added below. Anyone with its link reads it without signing in, so the link ends in a token that is hard to guess. It names no **Member** and gives no reasons. _Avoid_: Invoice, nota (in code)

**Business day**: The day a sale counts toward, based on the **Venue**'s cutoff time (06:00 by default). Anything before the cutoff belongs to the previous day, so a **Bill** paid at 02:00 on Saturday counts toward Friday. _Avoid_: Date, calendar day

## Events

**Command**: A request to change a **Venue**, such as "start a session on Table 3". The **Venue**'s Durable Object handles **Commands** one at a time. _Avoid_: Action, mutation

**Event**: A fact that already happened in a **Venue**, such as `SessionStarted.v1`. **Events** never change once written. _Avoid_: Message (that is the queue envelope), log

**Outbox**: The **Events** a **Venue** wrote that the queue hasn't accepted yet. Its alarm sends them on in batches, and cron wakes a **Venue** whose outbox fell behind. _Avoid_: Pending events, queue (that carries them on)

**Handler**: Code that reacts to **Events** from the queue, such as the reports, receipts, email and cleanup **Handlers**. Every **Handler** must give the same result when it sees the same **Event** twice. _Avoid_: Listener, subscriber, worker

**Dead letter**: A queue message that failed every try. Qulo keeps it in D1, with its tries and last error, until an **Operator** replays it. _Avoid_: Failed event (the **Event** is fine, its message failed), poison message

**Operator**: A **User** who runs Qulo itself, listed by id in `OPERATOR_USER_IDS`. Only an **Operator** can open the hidden operator pages, such as the **Dead letters**. It isn't a **Role**, and no **Venue** grants it. _Avoid_: Admin (a starter **Role**), superuser, staff

**Read model**: Data in D1 built by a **Handler** from **Events**, such as daily revenue, table usage and item sales. It can lag a few seconds behind. _Avoid_: Projection (fine in docs about the pattern), view, cache
