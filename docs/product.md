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
- **Owners** and the managers they trust: they set up tables, rates, the menu, staff and **Roles**, and read the reports.
- **Reviewers** of this portfolio: they will spend about a minute, mostly in the demo.

Defaults fit Indonesian venues: prices in rupiah, the Asia/Jakarta time zone, and Cash, QRIS and e-wallet payments. The UI and docs are in English.

## What it does

### Sign up and set up

- Sign in with Google or a magic link. There are no passwords.
- Create a **Venue**. The creator becomes its **Owner**.
- Answer setup: each business rule is a **Venue setting**, explained in plain words with the usual answer already selected. Every answer can change later. See [Venue settings](#venue-settings).
- Make **Roles** from a list of **Permissions**. Every **Venue** starts with an Admin and a Cashier **Role**, which it can edit or delete.
- Invite staff by email with a **Role**. Qulo emails the link within about a minute, and the inviter can also copy it. They accept by signing in.
- See every **Member** with their **Role**, change a **Member**'s **Role**, or remove a **Member**. The **Owner** can't be removed or given another **Role**.
- Set up **Table types**, **Tables**, **Rate rules**, **Special dates** and **Packages**. Setup gives each **Table type** one hourly rate for the whole week, Rp30,000 suggested. On the Rates page, a **Member** with the `manage-rates` **Permission** splits the week into **Time windows** for day and night rates, and adds **Special dates**, each with its own **Time windows**. A **Table type** added later gets its rate in the same form. Saving is refused while any minute has no rate or more than one, and the times are named. A change to **Rate rules** prices **Sessions** from then on and never reprices a stopped **Session**. Setup suggests one **Table type**, Regular, with four **Tables** named 1 to 4, which the **Venue** can change. Removing a **Table** or **Table type** archives it, so past **Sessions** still name it.
- A **Package** has a name, one **Table type**, a play time from 1 minute to 24 hours, a price, and an hourly rate for time played past it, used when the **Venue** prices that time at the **Package**'s own hourly rate. Left blank, that rate is the **Package**'s price per hour. A **Venue** starts with no **Packages**: setup doesn't ask for them. Archiving a **Package** hides it for new **Sessions**, and **Sessions** that already started keep the terms they copied.
- Set up the Menu on the Menu page: **Menu categories**, such as Drinks, and the **Menu items** in them. A **Menu item** has a name, one **Menu category**, a price in whole rupiah and an "available" toggle. The **Venue** puts its **Menu categories** in order, and the **Menu items** of each. Names are unique among the active **Menu categories**, and among all the active **Menu items** of the **Venue**, compared without case. Archiving a **Menu item** takes it off the Menu, and past **Orders** still name it. A **Menu category** with active **Menu items** can't be archived, and the refusal names them. A **Venue** starts with no Menu: setup doesn't ask for one. Changing the Menu needs `manage-menu`, and any **Member** can read it. A name holds up to 40 characters, and a price up to Rp100,000,000.
- Set up the **Payment methods** the **Venue** accepts.

### Run the floor

- The **Board** shows every **Table** live on every tablet: Free, Playing, Time's up, and Reserved.
- Start an **Open session** or a **Package session** on a free **Table**. A **Table** whose **Table type** has no **Rate rules** can't start one, and the **Board** points to the Rates page.
- Stop a **Session**: its **Table** is Free again, and the **Session** waits in a short "Awaiting payment" list with its table time until it is paid. The **Board** is the **Venue**'s main page, for any **Member**. While a **Table** plays, it shows the running time and an estimate of the table time so far. The list shows the 10 newest. Cancelling a **Session** started by mistake comes later.
- Move a **Session** to another **Table**. Each **Segment** is priced by its own **Table type**.
- Move opens on a Playing **Table**'s card. It offers the Free **Tables**, grouped by **Table type**, that the **Session** may move to. The move ends one **Segment** and starts the next at the same moment, by the server clock, and the running time keeps counting from the **Session**'s start. Moving onto a Reserved **Table** clears its flag, and the picker marks those **Tables** Reserved. A **Table type** with no **Rate rules** isn't offered. A **Package session** follows the "move to another **Table type**" **Venue setting**:
  - **Keeps counting:** every Free **Table** is offered, and the countdown goes on.
  - **Same Table type only:** only the **Tables** of its **Table type** are offered, and a move to another is refused with a clear message.
  - **The Package ends:** the picker says, under each other **Table type**, that the **Package** ends at the move. After the move, the card shows "Time's up" with the time since the move counting as overtime, priced by the new **Table type**'s **Rate rules** (P5, P6).
- When a **Session** that moved stops, its table time shows one **Line** per **Segment**, each named by its **Table**.
- Mark a **Table** as Reserved, with an optional note such as "Budi, 20:00", and clear it. It has no countdown. Starting a **Session** on the **Table** clears it. A Playing **Table** can be Reserved for after its **Session**, since the flag is only a note for staff. The note holds up to 40 characters.
- A **Package session** shows "Time's up" when its time runs out. Qulo never stops a **Session** by itself. A person decides.
- Start offers an **Open session** or one of the active **Packages** of the **Table**'s **Table type**, or starts an **Open session** at once when that **Table type** has none. The **Session** copies the **Package**'s terms when it starts, so editing or archiving the **Package** later never changes it. Its card shows the time left, turns amber "Ending soon" for the warning, then red "Time's up" with the overtime running. Every tablet changes at the same moment, by the server clock. Time's up comes at the start's whole minute plus the **Package**'s minutes, as pricing counts whole minutes (P1), so it can come up to 59 seconds before a stopwatch would.

### Sell food and drinks

- Every **Session** has exactly one **Bill**, opened when it starts, and its **Orders** belong to that **Bill**. A **Counter sale** is a **Bill** with **Orders** and no **Session**.
- Sell at the counter, without a **Table**, with a **Counter sale**, such as a drink for someone watching. A **Member** with `add-orders` presses "New Counter sale" in "Awaiting payment" on the **Board**, with an optional label of up to 40 characters, such as "Bar, Budi". Its **Orders** open at once, and a **Member** adds and voids them as on a **Session**. An open **Counter sale** shows in "Awaiting payment" beside the stopped **Sessions**, with its food and drinks, on every tablet within a second. Its **Bill** has **Orders**, discount, service charge, tax and **Payments** only: table time and the **Minimum charge** never apply. An empty **Counter sale** can be cancelled, and one with **Orders** once every **Order** is voided. A cancelled one leaves the list and stays on record. See [ADR 0010](./adr/0010-counter-sale-is-a-bill-without-a-session.md).
- "Orders" on a Playing or Time's up **Table**'s card or an "Awaiting payment" row opens the **Orders** on the **Session**'s **Bill**, or on the **Counter sale**. Any **Member** can see them. A **Member** with `add-orders` picks one available **Menu item**, a quantity from 1 to 99 and an optional note of up to 100 characters. The **Order** copies the **Menu item**'s name and price, so editing or archiving the **Menu item** later never changes it.
- The picker shows the active **Menu items** by **Menu category**, in the **Venue**'s order, and hides archived ones. A sold-out **Menu item** is marked and can't be ordered. A **Member** with `set-menu-availability` marks a **Menu item** sold out or available again from the picker, as on the Menu page. It needs `set-menu-availability`, which the Cashier **Role** starts with.
- A **Member** with `void-orders` voids an **Order** with a reason of up to 200 characters, until the **Bill** is paid. A voided **Order** stays on the list, struck through, with who voided it and why, and isn't billed. Voiding it again is refused.
- The **Table**'s card and the "Awaiting payment" row show what the **Orders** that aren't voided cost, as "Food and drinks", once there are some. Every tablet shows a change within a second. The Cashier **Role** starts with `add-orders` and `void-orders`.

### Check out

- Stop the **Session** and see the **Bill**: one **Line** per **Segment**, the **Orders**, then discount, service charge, tax and total rounding. "See the Bill" after a stop, or "Bill" on an "Awaiting payment" row, opens it. Any **Member** who can see the **Board** can see it.
- A Playing or Time's up **Table**'s card shows "Bill so far" once there are **Orders** or charges, and its "Bill" opens an estimate of the same **Bill** up to now, which updates every minute while it is open.
- A **Counter sale**'s "Bill" shows its **Orders**, then discount, service charge, tax and total rounding.
- The table time on the **Bill** is the one priced at the stop, or at an **Override** of the times, with the pricing settings then. A change of settings later never changes it. The **Orders**, discount, service charge, tax and total rounding follow the **Venue settings** in force when the **Bill** is shown, until it is paid. A voided **Order** stays in the **Orders** list and isn't on the **Bill**.
- Each table time **Line** shows the minutes billed and played, and "Show how table time was priced" lists each piece with its times, minutes and hourly rate. The amounts line up in one column on a tablet and on a phone.
- A **Member** with `apply-discounts` gives a **Discount** on an unpaid **Bill**, a **Session**'s or a **Counter sale**'s, from its "Bill": a percentage from 0% to 100% with up to two decimal places, or an amount in whole rupiah, with a reason of up to 200 characters. They change it or take it off, with a reason, until the **Bill** is paid. The discount **Line** shows the reason, and an amount never takes off more than the subtotal (P9): the **Line** says when it stops there. The service charge and tax are priced after it (P11), and a Playing **Table**'s "Bill so far" takes it off on every tablet within a second. Each change is recorded with who made it, when, the discount before and after, and why. The Cashier **Role** starts without `apply-discounts`.
- A **Member** with `record-payments` presses "Take payment" on a stopped **Session**'s or a **Counter sale**'s **Bill**. It records up to 10 **Payments**, each with one of the **Venue**'s **Payment methods** and an amount from Rp1 to Rp100,000,000. A **Payment** copies its method's name, so renaming or removing the method later never changes it. Qulo records them by hand and never moves money. A Playing **Table**'s **Bill** can't be paid until the **Session** stops. The Cashier **Role** starts with `record-payments`.
- If the customer paid too much, the **Member** picks whether the extra is change given back or a **Tip**, and the paid **Bill** shows both. Every **Payment method** can give change.
- If the customer paid too little, the **Member** keeps the rest as a **Balance owed** under the customer's name, up to 80 characters, with an optional note of up to 200 and no contact details. It needs `record-balances-owed`. Or they make a **Write-off** of the rest with a reason of up to 200 characters, which needs `record-write-offs`. A **Bill** can have a **Balance owed** with no **Payment** at all. The Cashier **Role** starts with neither.
- "Close the Bill" pays it in one step. Qulo checks the total the **Member** saw against the **Bill** priced now, and refuses if it changed, such as from an **Order** added on another tablet. Once two tablets try to pay the same **Bill**, the second is refused and sees it paid.
- A **Bill** with a **Balance owed** or a **Write-off** is closed, like one paid in full. Its **Session** or **Counter sale** leaves "Awaiting payment" on every tablet within a second, and the **Bill** shows who closed it, when, each **Payment**, the change, the **Tip**, and any **Balance owed** or **Write-off**.
- Closing stores every **Line** as it was paid. A later change of **Venue settings** never reprices it, and only a **Correction** changes it. No **Order**, **Discount** or **Override** is accepted after it.
- Revenue counts on the **Business day** the **Bill** closes, not the day the **Session** started.
- Show the **Receipt** as a link and a QR code. Print it from the browser.
- The paid **Bill** shows its **Receipt** link and QR code at once. The customer scans it or the **Member** sends the link. The page needs no sign-in, never expires, and prints on a 58 or 80 mm receipt printer or on A4.
- A **Receipt** shows the **Venue**'s **Receipt** details as they were when the **Bill** closed, the paid **Lines** with each **Table**'s times and minutes, the total, each **Payment**, the change, the **Tip**, and what was left as a **Balance owed** or written off. Below that it lists what happened since: each collection, later **Write-off** and **Correction**, and the corrected total.
- A **Receipt** shows only its own **Bill**. It names no **Member**, and leaves out the customer's name and note on a **Balance owed** and every reason. A link that is wrong, or whose **Receipt** hasn't arrived yet, shows the same "on its way" page. A **Bill** paid before **Receipts** shipped has none.

### Fix mistakes

Real nights go wrong: a cashier forgets to press start, a customer pays with the wrong method, or pays too little. Every fix needs the matching **Permission** and a reason, and is recorded with who made it and when. See [ADR 0009](./adr/0009-overrides-and-corrections.md).

- Make an **Override** of a **Session**'s start or stop time, a **Line**'s amount, an **Order**'s price or quantity, or the **Minimum charge**.
- "Fix times" on a Playing **Table**'s card or an "Awaiting payment" row shows each time as Qulo recorded it and as it is in force: the start, each move, and the stop. A **Member** with "override-session-times" changes any of them, with a reason, until the **Bill** is paid. A move is one moment, so fixing it moves the end of one **Segment** and the start of the next together. The times must stay in order, none may be in the future, and each **Table** must be played for at least 1 minute. The **Board**, the estimate and Time's up follow the fixed times at once, and a stopped **Session**'s table time is priced again. The card and the row say "Times fixed", and any **Member** can see the history: the recorded time, the new one, who and why. A time moves at most 24 hours from the recorded one, and the reason holds up to 200 characters. A new price uses the **Venue**'s pricing settings at the fix, with each **Segment**'s original **Rate rules**.
- "Change" on an **Order**'s **Line** in the **Bill** sets its price each, from Rp0, and its quantity, from 1 to 99, with a reason of up to 200 characters. It needs `override-orders`, works on a running **Session**, a stopped one and a **Counter sale**, and is refused for a voided **Order**. To take an **Order** off the **Bill**, void it. The **Orders** list, the **Bill** and "Food and drinks" on the **Board** use the price in force, and voiding it later takes that price off.
- "Change" on a stopped **Session**'s table time **Line**, its **Package** **Line** or its **Minimum charge** **Line** sets a new amount, from Rp0 to Rp100,000,000, with a reason. "Skip it" on the **Minimum charge** sets it to Rp0. It needs `override-lines`. A running **Session**'s table time isn't priced yet, so its **Lines** can't be changed, and a **Counter sale** has no such **Lines**. The **Minimum charge** tops up the table time after its **Overrides**. Putting the amount Qulo worked out back makes the **Line** plain again.
- A changed **Line** keeps the amount Qulo worked out: the **Bill** shows the amount in force, marks the **Line** "Changed", and says what Qulo worked out and why. The discount, service charge, tax and total rounding are worked out again from the amounts in force. "Show changes" on the **Bill** lists every **Override** of a **Line** or an **Order** for any **Member** who can see the **Bill**: the value before, the new one, who, when and why.
- Fixing a stopped **Session**'s times prices its table time again and drops every **Line** **Override** on that **Session**. The **Bill** says which ones were dropped and when, and the **Member** can make them again.
- No **Override** once the **Bill** is paid: that is a **Correction**.
- A paid **Bill** is never edited. A **Correction** adds a refund, an extra **Payment**, a change of **Payment method** or a price fix after its paid **Lines**. The **Receipt** shows the history.
- "Paid Bills" on the **Venue**'s page lists the **Bills** that closed on a **Business day**, newest first, for any **Member**: what each was for, when and by whom it closed, its total, and its corrected total when a **Correction** changed it. It opens on today's **Business day**, and "Day before", "Day after" and a date pick another. It shows up to 200 a day. "Bill" shows the paid **Bill**.
- A **Member** with `correct-bills` presses "Correct this Bill" on a paid **Bill**, from Paid Bills, Balances owed or the **Board**, and adds one **Correction** with a reason of up to 200 characters:
  - A refund gives money back with one of the **Venue**'s **Payment methods**. It can't make the **Bill** pay out more than it took in: its **Payments** less the change, the **Tip**, each collection of its **Balance owed** and each extra **Payment**, less each earlier refund. The total stays.
  - An extra **Payment** records money the customer paid after the **Bill** closed, with one of the **Venue**'s **Payment methods**.
  - A change of **Payment method** moves one whole **Payment**, made at checkout, toward the **Balance owed** or as an extra **Payment**, to another of the **Venue**'s **Payment methods**.
  - A price fix lowers or raises the total by an amount, but never below Rp0.
- The **Bill** shows its paid **Lines**, then each **Correction** with its **Business day**, who made it, when and why, then the corrected total and what it took in. The paid **Lines**, **Payments** and **Balance owed** never change. When another tablet corrected the same **Bill** first, Qulo refuses and shows the **Bill** as it is now.
- A **Correction** counts toward the **Business day** the "Corrections count toward" **Venue setting** chooses: the day it was made, or the day the **Bill** closed. The **Bill** stays in Paid Bills on the day it closed. The Cashier **Role** starts without `correct-bills`.
- Collect a **Balance owed** later. "Balances owed" on the **Venue**'s page lists every open one, newest first, for any **Member**: the customer's name, the note, what is left of how much, the **Bill**'s **Table** or **Counter sale**, and when and by whom it closed. "Bill" shows the paid **Bill** with its history.
- A **Member** with `collect-balances-owed` presses "Collect" and records one **Payment** with one of the **Venue**'s **Payment methods**, from Rp1 up to what is left. Part of it leaves the rest owed, and all of it settles the **Balance owed**: it leaves the list and stays on its **Bill**'s history. If the customer hands over more, the **Member** gives back the change. The **Payment** copies its method's name. The Cashier **Role** starts without `collect-balances-owed`.
- A **Member** with `record-write-offs` presses "Write off the rest" and gives up all that is left, with a reason of up to 200 characters. It settles the **Balance owed** too.
- Each collection and **Write-off** counts on the **Business day** it happens: reports show it as collected that day, not as new sales. The paid **Bill** never changes: its **Lines**, **Payments** and total stay, and its **Balance owed** shows each collection, any **Write-off** of the rest, and what is still owed. When another tablet collected first, Qulo refuses and shows what is left now.

### Reports

- "Reports" on the **Venue**'s page opens today's report. A **Member** with `view-today-report` sees today's **Business day** only; the Cashier **Role** starts with it. A **Member** with `view-all-reports` steps to the day before or after, picks a date, or picks a range of up to 31 days, and a range adds up per day and in total.
- Revenue per **Business day**, split into table time and food and drinks, after the discount, then the discount, service charge, tax and total, with **Corrections**, **Balances owed**, collections, **Write-offs** and **Tips** shown apart. A **Balance owed** shows as unpaid on the day its **Bill** closed. Collecting it later shows as collected on the day it is paid, not as new sales. A **Counter sale** counts as food and drinks.
- A **Correction** shows on the **Business day** it counts toward, and the report lists the **Bills** it corrected, each marked as corrected with its total after the newest **Correction** and a link to its **Receipt**. The report says which **Business day** **Corrections** count toward, as the **Venue setting** says now.
- Table usage: hours played and **Sessions** per **Table**, from paid **Sessions**, on the **Business day** their **Bill** closed. The hours are the minutes played, after any **Override** of the times, not the minutes billed. A **Session** that moved counts on each **Table** it played on.
- Best-selling **Menu items**: the quantity and amount of each, from paid **Bills**, at the price each **Order** was billed, before the discount. Voided **Orders** don't count.
- Each **Role** has a **Permission** for today's report and one for any range.
- The report page says it can lag a few seconds behind the **Board**, and "Refresh" reads it again.

### Leave

- The **Owner** can delete the **Venue**. It disappears at once, and all of its data is erased soon after.
- The **Owner** can hand the **Owner** **Role** to another **Member** who owns no other **Venue**, and picks the **Role** they keep.
- A **Member** can leave a **Venue** on their own. The **Owner** hands over the **Owner** **Role** first.
- A **User** can delete their account. An **Owner** must hand over the **Role** or delete the **Venue** first.

### Try the demo

- "Try the demo" on the landing page creates a **Demo venue** from seed data with no sign-up: tables, rates, a menu, live **Sessions** and two weeks of past sales.
- One press opens the **Board**: the security check runs while the landing page is open and asks the visitor to do something only if Cloudflare is unsure. If the demo doesn't start, the page says why and the button tries again.
- The visitor is its **Owner**. The **Demo venue** is deleted after 24 hours, and the visitor with it. A banner on every page of the demo says when, and that signing out leads to signing up.
- The **Board** opens busy: four **Tables** playing, one **Package session** near its end, one **Session** that moved to VIP, one awaiting payment and one Reserved **Table**. The reports hold the 14 **Business days** before today.
- At most 40 **Demo venues** start in 24 hours, so the demo stays inside the Free plan. Past that, the demo says to come back later or sign up.

### Public pages

- The landing page at `/` shows a signed-out visitor what Qulo does, a still picture of the **Board**, "Try the demo", "Sign in", and how Qulo is built. A signed-in **User** at `/` sees their **Venues**.
- Sign-in is at `/sign-in`. A signed-in **User** who opens it goes home, or on to the page it was asked to return to.
- The [Privacy Policy](https://qulo.ahargunyllib.dev/privacy) is at `/privacy` and the [Terms](https://qulo.ahargunyllib.dev/terms) are at `/terms`. Both show whether or not anyone is signed in, and print. Their text is Markdown in `apps/web/src/legal`. Change the "Last updated" date with the text.

### Behind the scenes

- Reports and **Receipts** are built from **Events** after the fact, so they can lag a few seconds behind the **Board**.
- A queue message that fails every try waits on a hidden page for an **Operator**, who fixes the cause and replays it. A replay never counts anything twice.

## How pricing works

Every rule in _italics_ is a **Venue setting**. The steps show the suggested answer. See [Pricing rules](#pricing-rules).

1. A **Session** has one or more **Segments**. Each **Segment** has a **Table**, a start and an end. Pricing counts whole minutes (P1).
2. Each **Segment** is split wherever a **Time window** of its **Table type** begins or ends, in the **Venue**'s local time. On a **Special date**, that date's **Time windows** replace the weekly ones. Each piece is priced at its **Rate rule**. What a **Special date** covers is P2. Joining pieces is P3, and daylight saving is P4.
3. For a **Package session**, the first part of the time is covered by the **Package** price. Time played after the **Package** ends is priced _by the **Rate rules** in step 2, or at the **Package**'s own hourly rate_. When the **Session** moves to a **Table** of another **Table type**, _the **Package** keeps counting, the move is allowed only within the same **Table type**, or the **Package** ends at the move_. How the **Package** ends at a move is P5 and P6.
4. Billable time for the whole **Session** rounds _up_ to the _**Rounding step**_, after _0 grace minutes_ past a whole step that are not billed. For a **Package session**, only the time after the **Package** counts. The extra minutes are priced at the rate of the last piece. Rounding that takes minutes away is P7.
5. If table time costs less than the _**Minimum charge**_, the **Minimum charge** applies, _to **Open sessions** only_. How the **Minimum charge** shows on the **Bill** is P8. A **Counter sale** has no table time, so steps 1 to 5 never apply to it.
6. **Orders** are added at the prices copied when they were ordered, or at the price and quantity of their newest **Override**.
7. The discount applies next, then the service charge _on table time and on food and drinks_, then tax _on the total after service_. _Prices exclude tax_. Each one is a separate **Line**. The discount limit and split are P9, included tax is P10, and when a **Line** appears is P11.
8. The total _isn't rounded_. A **Venue** can round it to the nearest Rp100, Rp500 or Rp1,000, as a separate **Line**.

All amounts are whole rupiah. Each step rounds to the nearest rupiah, and halves round up. An **Override** of a table time, **Package** or **Minimum charge** **Line** replaces that **Line**'s amount after steps 1 to 4, or after step 5 for the **Minimum charge**. Steps 5 to 8 then use the amounts in force. **Corrections** come after payment, after the paid **Lines**.

### Pricing rules

The pricing engine follows these rules. The owner decided P2 and P12 on 12 December 2026, and the rest on the same day.

- **P1. Whole minutes.** Pricing drops the seconds of each start and end, and counts whole minutes.
- **P2. A Special date covers its Business day.** A **Special date**'s **Time windows** replace the weekly ones from the **Business day** cutoff on that date to the cutoff on the next date. A window that crosses midnight runs into the next date, like a weekly window. A window that crosses the cutoff wraps to the start of the **Business day**. With a 06:00 cutoff, play from 23:00 on 31 December to 02:00 on 1 January is priced by 31 December's windows, and play from 00:00 to 02:00 on 31 December is priced by the weekly windows. Several entries for the same date are read together.
- **P3. Pieces at the same rate are joined.** Pieces of a **Segment** next to each other at the same rate become one piece, so a boundary between two equal rates never changes the amount.
- **P4. Daylight saving.** Each minute is priced by the **Time window** that the **Venue**'s wall clock shows. Pieces count the minutes that really passed. Both passes through a repeated hour are priced by the clock, and a skipped hour is never played.
- **P5. The Package ends only at a move to another Table type.** When the **Package** ends at the move, it covers time until the first move to a **Table** of another **Table type**. A move to a **Table** of the same **Table type** keeps counting.
- **P6. Time after that move is priced by Rate rules.** After the **Package** ends at a move to another **Table type**, the time after the move is priced by the new **Table type**'s **Rate rules**, whatever the **Package** overtime setting says. Overtime before the move, on the **Package**'s **Table type**, follows the setting. When the **Package** keeps counting, overtime follows the setting on every **Segment**, with one **Line** per **Segment**.
- **P7. Rounding that takes minutes away.** Minutes that rounding down or to the nearest step takes away come off the last piece first, then the piece before it, so no piece bills fewer than zero minutes.
- **P8. The Minimum charge is a top-up Line.** A **Line** adds the difference between table time and the **Minimum charge**. When it applies to every **Session**, the **Package** price counts as table time.
- **P9. Discount limit and split.** A discount amount never goes above the subtotal. The discount is split between table time and food and drinks in proportion to each, so the service charge applies to what is left of each part. The table time share rounds half up, and the rest goes to food and drinks.
- **P10. Included tax.** When prices include tax, the tax **Line** shows the tax already inside the total, `amount × rate ÷ (100% + rate)`, and adds nothing.
- **P11. When a Line appears.** Service charge and tax **Lines** appear only when their rate is above 0. A total rounding **Line** appears only when it changes the total. A discount **Line** appears whenever a discount is given, even a zero one.
- **P12. Rate rules can't overlap.** Saving **Rate rules** is refused while any **Time window** leaves a gap or overlaps another, on the week or on a **Special date**. The refusal names each uncovered or overlapping time in plain words.
- **P13. Line labels.** **Line** labels are plain, such as "Table time", "Overtime", "Discount 10%", "Tax 11% (included)" and "Rounding". The UI can build richer text from each **Line**'s details.

### Example

Regular tables cost Rp30,000 an hour from 10:00 to 18:00 and Rp40,000 an hour the rest of the day. A group plays from 17:30 to 18:47. The **Rounding step** is 15 minutes, rounding up, with no grace minutes.

- 17:30 to 18:00 is 30 minutes at Rp30,000 an hour, which is Rp15,000.
- 18:00 to 18:47 is 47 minutes. Rounding the whole **Session** from 77 to 90 minutes adds 13 minutes to this last piece, so it is billed as 60 minutes at Rp40,000 an hour, which is Rp40,000.
- Table time is Rp55,000.

## Venue settings

Each **Venue** chooses these during setup. The suggested answer comes first. See [ADR 0008](./adr/0008-every-business-rule-is-a-venue-setting.md).

| Area | Setting and suggested answer |
| --- | --- |
| Time | Time zone: Asia/Jakarta. **Business day** cutoff: 06:00. |
| Billable time | **Rounding step**: 15 minutes, any value from 1 to 60. Direction: up, or to the nearest step, or down. Grace minutes past a step: 0. |
| **Minimum charge** | Amount: none. Applies to: **Open sessions** only, or every **Session**. |
| **Packages** | After the **Package**: **Rate rules**, or the **Package**'s own hourly rate. Move to another **Table type**: the **Package** keeps counting, or same **Table type** only, or the **Package** ends. Warn before time is up: 5 minutes. |
| Service charge | Rate: none. Applies to: table time and food and drinks, or one of them. |
| Tax | Rate: none. Prices exclude tax, or include it. Tax counts the service charge, or doesn't. |
| Total | Not rounded, or rounded to the nearest Rp100, Rp500 or Rp1,000. |
| **Payments** | **Payment methods**: Cash, QRIS and e-wallet, plus any the **Venue** adds. |
| **Corrections** | Count toward: the **Business day** of the **Correction**, or of the original **Bill**. |
| **Receipt** | **Venue** name, address, tax ID and a footer note. |

Percentages are stored as whole basis points: 11% is 1100, so a rate can have up to two decimal places, from 0% to 100%. Money is whole rupiah. Grace minutes go from 0 to 59 and must be fewer than the **Rounding step**. The **Package** warning goes from 0 to 60 minutes, and 0 means no warning. A **Venue** has 1 to 12 **Payment methods**, each with its own name of up to 30 characters. It can remove any of them, the suggested ones too. Every **Receipt** detail is optional: without a name, the **Receipt** shows the **Venue**'s name. The name holds up to 80 characters, the address and the footer note up to 200, and the tax ID up to 40.

A **Venue setting** change prices **Bills** from then on and never reprices a paid **Bill**. Only a **Member** with the `manage-settings` **Permission** sees or changes the settings.

## Principles

- **The board is the truth.** Every tablet sees the same **Board** within a second. Two cashiers can never start the same **Table**.
- **Time comes from the server.** Timestamps come from the server clock, never the tablet, and are stored in UTC. An **Override** can fix a **Session**'s times, and Qulo keeps both the old time and when the fix was made.
- **Every hall sets its own rules.** When a rule could differ between halls, it is a **Venue setting**, not our choice.
- **Nothing silently changes money.** A paid **Bill** changes only through a **Correction**. Every change to a **Session** or a **Bill** is recorded as an **Event** with who made it and why.
- **Fast on a cheap tablet.** Large touch targets, a dark theme that works in a dim hall, and numbers that line up.
- **Easy at any age.** Many owners and cashiers are older and not used to apps. Text starts at 19px, nothing important is pale grey, buttons have solid borders and plain-word labels, and each **Table**'s status is a solid color with its name in words.
- **Free means free.** No plans, no limits beyond what the free infrastructure allows, and no ads.

## Non-goals for now

- Paid plans or billing for Qulo itself.
- More than one **Venue** per account, or chains and franchises.
- Payment gateways, card terminals or moving any money.
- Hardware: receipt printer drivers, cash drawers or table light relays. Browser printing works with printers that support it.
- Inventory, stock counts, recipes or item modifiers.
- Split bills: dividing one **Session**'s **Bill** into several **Bills**. One **Bill** can still take several **Payments**.
- Working offline. When the connection drops, Qulo shows a banner and blocks changes until it comes back.
- Online booking by customers.
- An Indonesian translation of the UI. It can come later if a real venue asks.
- Shared-tablet PIN switching between cashiers. Each **Member** signs in with their own account.

## Success for v1

- A reviewer clicks "Try the demo" and is starting a **Session** on the **Board** within 10 seconds.
- A real venue can run a full night on Qulo: tables, food and drinks, checkout and the next morning's report.
- Qulo runs on the Cloudflare Workers Free plan with room to spare.
