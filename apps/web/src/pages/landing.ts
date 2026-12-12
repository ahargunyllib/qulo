import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { githubUrl, siteFooter, siteHeader } from "../components/site.ts";
import { TryDemo } from "../components/try-demo.ts";

export const LandingMessage = UiSchema.TaggedEnum({});

type H = Html.H<typeof LandingMessage.Type>;

/** A Table on the picture of the Board. */
interface SampleTable {
  readonly name: string;
  /** `data-status` on the real Board card, which picks its colors. */
  readonly status: "free" | "playing" | "warning";
  readonly label: string;
  readonly reserved?: string;
  readonly clock?: string;
  readonly lines: readonly string[];
  readonly food?: string;
}

/**
 * One moment on a Board, at 20:17:40: the four Table statuses a cashier
 * sees most. Regular Tables cost Rp30,000 an hour.
 */
const sampleTables: readonly SampleTable[] = [
  {
    name: "1",
    status: "playing",
    label: "Playing",
    clock: "1:12:40",
    lines: ["Since 19:05 · about Rp36,000 so far"],
    food: "Rp42,000",
  },
  {
    name: "2",
    status: "warning",
    label: "Ending soon",
    clock: "0:08:20 left",
    lines: ["2 hours · ends 20:26"],
  },
  { name: "3", status: "free", label: "Free", lines: [] },
  {
    name: "4",
    status: "free",
    label: "Free",
    reserved: "Budi, 21:00",
    lines: [],
  },
];

/**
 * The Board, drawn with its real card styles, still and not interactive.
 * One label tells a screen reader what it shows.
 */
const boardPicture = (h: H) =>
  h.figure
    .class("landing-board")
    .attrs({
      role: "img",
      "aria-label":
        "Qulo’s Board on a tablet. Table 1 is playing, 1 hour 12 minutes in, with Rp42,000 of food and drinks. Table 2’s 2-hour Package is ending soon, with 8 minutes left. Table 3 is free. Table 4 is free and reserved for Budi at 21:00.",
    })
    .children(
      h.ul.class("board-grid").children(
        ...sampleTables.map((table) =>
          h.li
            .class("board-table")
            .attrs({
              "data-status": table.status,
              "data-reserved":
                table.reserved === undefined ? undefined : "true",
            })
            .children(
              h.div
                .class("board-table-head")
                .children(
                  h.span
                    .class("board-table-name")
                    .children(
                      h.span.class("board-table-word").children("Table "),
                      table.name
                    ),
                  h.span
                    .class("board-badges")
                    .children(
                      table.reserved === undefined
                        ? null
                        : h.span.class("board-reserved").children("Reserved"),
                      h.span.class("board-status").children(table.label)
                    )
                ),
              h.div
                .class("board-table-body")
                .children(
                  table.clock === undefined
                    ? null
                    : h.p.class("board-clock").children(table.clock),
                  ...table.lines.map((line) =>
                    h.p.class("muted").children(line)
                  ),
                  table.reserved === undefined
                    ? null
                    : h.p.class("board-reservation").children(table.reserved)
                ),
              table.food === undefined
                ? null
                : h.p
                    .class("board-food")
                    .children(
                      h.span.children("Food and drinks"),
                      h.span.class("money").children(table.food)
                    ),
              table.status === "free"
                ? h.span
                    .class("button button-primary board-action")
                    .children("Start")
                : null
            )
        )
      )
    );

/** One Line of the sample Bill: a label, a detail, the amount, and how it was priced. */
const billLine = (
  h: H,
  label: string,
  detail: string,
  amount: string,
  pieces: readonly string[] = []
) =>
  h.li
    .class("bill-line")
    .children(
      h.span.class("bill-label").children(label),
      h.span.class("money bill-amount").children(amount),
      h.span.class("muted bill-detail").children(detail),
      ...pieces.map((piece) => h.span.class("muted bill-piece").children(piece))
    );

/**
 * A Session that moved from Table 3 to VIP 1 across the switch to night
 * rates, as its Bill shows it: one Line per Table, priced piece by piece.
 */
const billPicture = (h: H) =>
  h.figure
    .class("card landing-bill")
    .attrs({
      role: "img",
      "aria-label":
        "A Bill. Table time on Table 3, 1 hour 15 minutes: 30 minutes at the day rate of Rp30,000 an hour and 45 minutes at the night rate of Rp40,000, Rp45,000. Table time on VIP 1 after the move, 1 hour at Rp60,000. Four iced teas, Rp32,000. Total Rp137,000.",
    })
    .children(
      h.ul
        .class("bill-lines")
        .children(
          billLine(h, "Table time, Table 3", "1 h 15 min", "Rp45,000", [
            "17:30–18:00: 30 min at Rp30,000 an hour",
            "18:00–18:45: 45 min at Rp40,000 an hour",
          ]),
          billLine(h, "Table time, Table VIP 1", "1 h", "Rp60,000", [
            "18:45–19:45: 1 h at Rp60,000 an hour",
          ]),
          billLine(h, "Iced tea", "4 × Rp8,000", "Rp32,000"),
          h.li
            .class("bill-line bill-total")
            .children(
              h.span.class("bill-label").children("Total"),
              h.span.class("money bill-amount").children("Rp137,000")
            )
        )
    );

/** What Qulo does besides pricing table time, each in a sentence or two. */
const features: readonly (readonly [string, string])[] = [
  [
    "Every tablet sees the same Board",
    "Start, stop and move tables from any tablet, and the others show it within a second. Two cashiers can’t start the same table. In dark mode it stays easy on the eyes in a dim hall.",
  ],
  [
    "Food and drinks on the same Bill",
    "Add Orders to a table’s Bill, or sell at the counter with no table. A voided Order stays on the list with who voided it and why.",
  ],
  [
    "Every fix has a reason",
    "Changing a start time or a price, or correcting a paid Bill, needs the right Permission and a reason. Qulo records who did it and when, and never edits a paid Bill in place.",
  ],
  [
    "The next morning’s report",
    "Revenue for each Business day, split into table time and food and drinks, with hours played per table and best sellers. Sales after midnight count toward the night they belong to.",
  ],
  [
    "Roles you make yourself",
    "Make Roles like Cashier or Floor lead from a list of Permissions, and invite staff by email. The Owner holds every Permission.",
  ],
  [
    "Free to use",
    "No plans, no ads, no card. Sign in with Google or a link sent to your email. There’s no password.",
  ],
];

/** How Qulo is built, for someone reviewing the portfolio. */
const stack: readonly string[] = [
  "Effect 4 end to end: the API, this web app and the schemas they share.",
  "One Cloudflare Worker serves the API and the app.",
  "Each Venue is one Durable Object. It handles every change in order and writes an Event in the same transaction.",
  "Queues carry the Events to the reports, the Receipts and the emails. D1 keeps what Venues share.",
  "It all runs on the Workers Free plan.",
];

/**
 * What a signed-out visitor sees at `/`: what Qulo is, the Board, "Try the
 * demo", and how it's built.
 */
export const LandingPage = Html.component({
  name: "LandingPage",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: LandingMessage,
}).make({
  init: () => ({}),
  update: {},
  head: () => [Head.title("Qulo · Point of sale for billiard halls")],
  view: (h) =>
    h.div.class("site").children(
      siteHeader(h),
      h.main.class("site-main landing").children(
        h.section
          .class("landing-hero")
          .attr("aria-labelledby", "landing-title")
          .children(
            h.div
              .class("landing-intro")
              .children(
                h.h1
                  .class("landing-title")
                  .attr("id", "landing-title")
                  .children(
                    "Every table’s time and Bill, live on every tablet."
                  ),
                h.p
                  .class("landing-lead")
                  .children(
                    "Qulo is a free point of sale for billiard halls. It times each table, prices it by your day and night rates, and puts food and drinks on the same Bill."
                  ),
                h.div
                  .class("landing-actions")
                  .children(
                    TryDemo(h, {}),
                    h.a
                      .class("button button-quiet landing-sign-in")
                      .attr("href", "/sign-in")
                      .children("Sign in")
                  )
              ),
            boardPicture(h)
          ),
        h.section
          .class("landing-section landing-pricing")
          .attr("aria-labelledby", "landing-pricing")
          .children(
            h.div
              .class("landing-copy")
              .children(
                h.h2
                  .attr("id", "landing-pricing")
                  .children("Table time, priced the way your hall prices it"),
                h.p.children(
                  "Give each Table type an hourly rate, split the week into day and night rates, and give holidays their own rates as Special dates. Sell Packages, like 2 hours for Rp50,000."
                ),
                h.p.children(
                  "When a group moves to a VIP table mid-game, each table’s time is priced at its own rate, on one Bill with their food and drinks."
                )
              ),
            billPicture(h)
          ),
        h.section
          .class("landing-section")
          .attr("aria-labelledby", "landing-features")
          .children(
            h.h2
              .attr("id", "landing-features")
              .children("The rest of the night"),
            h.ul
              .class("landing-features")
              .children(
                ...features.map(([title, text]) =>
                  h.li
                    .class("landing-feature")
                    .children(
                      h.h3.children(title),
                      h.p.class("muted").children(text)
                    )
                )
              )
          ),
        h.section
          .class("landing-section landing-built")
          .attr("aria-labelledby", "landing-built")
          .children(
            h.div
              .class("landing-copy")
              .children(
                h.h2.attr("id", "landing-built").children("How it’s built"),
                h.p.children(
                  "Qulo is a portfolio project that anyone can use for a real hall. The code is open."
                ),
                h.ul
                  .class("landing-stack")
                  .children(...stack.map((line) => h.li.children(line))),
                h.a
                  .class("button button-quiet landing-github")
                  .attr("href", githubUrl)
                  .children("Read the code on GitHub")
              )
          )
      ),
      siteFooter(h)
    ),
});
