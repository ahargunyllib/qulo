# Fix mistakes on the record: Overrides before payment, Corrections after

On a real night, things go wrong. A cashier forgets to press start, a customer pays with the wrong method, pays too little or pays too much. Qulo lets people fix all of these, but never silently.

- An **Override** changes something Qulo recorded or worked out: a **Session**'s or **Segment**'s start or stop time, a **Line**'s amount, an **Order**'s price or quantity, or skipping the **Minimum charge**. Each kind of **Override** is a separate **Permission**.
- A paid **Bill** is never edited. A **Correction** adds new **Lines** to it: a refund, an extra **Payment**, a change of **Payment method**, or a price fix. The **Receipt** shows the corrected total and the history. Making a **Correction** is its own **Permission**.
- A **Bill** can have several **Payments** in different **Payment methods**.
- When a customer pays too little, the **Member**, if their **Role** allows it, either keeps a **Balance owed** under the customer's name or makes a **Write-off**. When a customer pays too much, the extra is change or a **Tip**.

Every **Override** and **Correction** needs a reason and writes an **Event** with who made it and when. An **Override** of a time keeps both the time it replaces and the server time when it was made.

Which **Business day** a **Correction** counts toward is a **Venue setting** ([ADR 0008](./0008-every-business-rule-is-a-venue-setting.md)). The suggested answer is the day the **Correction** was made, so a closed day's report doesn't change. Reports mark corrected **Bills**.

**Revisit when:** **Venues** use **Corrections** often enough that they hide real problems, such as a cashier using refunds to take cash.

## Considered Options

- **Paid Bills can never change.** This was our first rule. It is simple and safe, but it leaves no honest way to fix a real mistake, so people would fix it outside Qulo.
- **Reopen a paid Bill, edit it and pay again, keeping each version.** It's flexible, but the money a report already counted can move, and the history is harder to read than added **Lines**.

## Consequences

- The **Bill** is a list of **Lines** that only grows once it is paid. Pricing works out the first **Lines**. **Corrections** only add to them.
- Reports and **Receipts** must show **Corrections**, **Balances owed**, **Write-offs** and **Tips** apart from sales.
- The policy test table gains a row for every **Override** and **Correction** **Permission**.
