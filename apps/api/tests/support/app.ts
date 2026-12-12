import { Api, ReplayFailed } from "@qulo/api";
import { Effect, FileSystem, Layer, Option, Path, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import type { HttpClient } from "effect/http";
import {
  Etag,
  FetchHttpClient,
  HttpPlatform,
  HttpRouter,
  HttpServerResponse,
} from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { afterEach } from "vite-plus/test";

import * as Guard from "../../src/abuse/guard.ts";
import * as RateLimiter from "../../src/abuse/rate-limiter.ts";
import * as Turnstile from "../../src/abuse/turnstile.ts";
import * as Account from "../../src/account/http.ts";
import * as Auth from "../../src/auth/auth.ts";
import type { GoogleClient } from "../../src/auth/google-sign-in.ts";
import * as Demo from "../../src/demo/http.ts";
import * as Visitors from "../../src/demo/visitors.ts";
import type { MessageBody } from "../../src/events/message.ts";
import * as Mailer from "../../src/mail/mailer.ts";
import * as Operator from "../../src/operator/http.ts";
import * as Receipts from "../../src/receipts/http.ts";
import * as Reports from "../../src/reports/http.ts";
import {
  BalanceOwedOutcome,
  BalancesOwedOutcome,
} from "../../src/venue/balance-owed-commands.ts";
import * as BalancesOwed from "../../src/venue/balance-owed-http.ts";
import { BillViewOutcome } from "../../src/venue/bill-commands.ts";
import * as Bills from "../../src/venue/bill-http.ts";
import { WatchBoard } from "../../src/venue/board-feed.ts";
import * as BoardLive from "../../src/venue/board-live-http.ts";
import { fromSettingsOutcome } from "../../src/venue/commands.ts";
import {
  CorrectedBillOutcome,
  PaidBillsOutcome,
} from "../../src/venue/correction-commands.ts";
import * as Corrections from "../../src/venue/correction-http.ts";
import {
  CancelledCounterSaleOutcome,
  StartedCounterSaleOutcome,
} from "../../src/venue/counter-sale-commands.ts";
import * as CounterSales from "../../src/venue/counter-sale-http.ts";
import { DeletedVenueOutcome } from "../../src/venue/delete-venue.ts";
import * as Venues from "../../src/venue/http.ts";
import {
  InvitedOutcome,
  JoinedOutcome,
  PendingInvitesOutcome,
  PreviewOutcome,
  RevokedOutcome,
} from "../../src/venue/invite-commands.ts";
import * as InviteSeal from "../../src/venue/invite-seal.ts";
import {
  MemberOutcome,
  MembersOutcome,
} from "../../src/venue/member-commands.ts";
import {
  ArchivedMenuCategoryOutcome,
  ArchivedMenuItemOutcome,
  MenuOutcome,
  OrderedMenuCategoriesOutcome,
  OrderedMenuItemsOutcome,
  SavedMenuCategoryOutcome,
  SavedMenuItemOutcome,
} from "../../src/venue/menu-commands.ts";
import * as Menu from "../../src/venue/menu-http.ts";
import { BillOrdersOutcome } from "../../src/venue/order-commands.ts";
import * as Orders from "../../src/venue/order-http.ts";
import {
  ArchivedPackageOutcome,
  PackagesOutcome,
  SavedPackageOutcome,
} from "../../src/venue/package-commands.ts";
import * as Packages from "../../src/venue/package-http.ts";
import {
  RatesOutcome,
  SavedRatesOutcome,
} from "../../src/venue/rate-commands.ts";
import * as Rates from "../../src/venue/rate-http.ts";
import { ReportDaysOutcome } from "../../src/venue/report-commands.ts";
import {
  ClearedReservationOutcome,
  ReservedTableOutcome,
} from "../../src/venue/reservation-commands.ts";
import * as Reservations from "../../src/venue/reservation-http.ts";
import {
  DeletedRoleOutcome,
  RolesOutcome,
  SavedRoleOutcome,
} from "../../src/venue/role-commands.ts";
import {
  BoardOutcome,
  MovedSessionOutcome,
  SessionTimesOutcome,
  StartedSessionOutcome,
  StoppedSessionOutcome,
} from "../../src/venue/session-commands.ts";
import * as Sessions from "../../src/venue/session-http.ts";
import {
  ArchivedTableOutcome,
  ArchivedTableTypeOutcome,
  OrderedTablesOutcome,
  SavedTableOutcome,
  SavedTableTypeOutcome,
  TablesOutcome,
} from "../../src/venue/table-commands.ts";
import * as Tables from "../../src/venue/table-http.ts";
import * as WideEvent from "../../src/wide-event.ts";
import { makeDatabase } from "./sqlite-d1.ts";
import type { VenueObjectStandIn } from "./venue-object.ts";
import { makeVenueObject } from "./venue-object.ts";

export const appUrl = new URL("https://qulo.test");

/** A stand-in for `INVITE_TOKEN_KEY`. Production's key is a secret. */
export const testInviteTokenKey = Redacted.make(
  "a test key, never used outside tests"
);

/** Seals Invite links with the test key, as the Worker and its Handler do. */
export const testInviteSeal = InviteSeal.layer(Option.some(testInviteTokenKey));

const SystemStub = HttpApiBuilder.group(Api, "system", (handlers) =>
  handlers.handle("health", () => Effect.die("not used in these tests"))
);

const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(
    disposers.splice(0).map(async (dispose) => {
      await dispose();
    })
  );
});

export interface AppOptions {
  readonly mailer?: Layer.Layer<Mailer.Mailer>;
  readonly google?: GoogleClient;
  readonly turnstile?: Turnstile.TurnstileKeys;
  /** Requests each address may make per action. Defaults to plenty. */
  readonly perAddress?: number;
  /** Answers the app's outgoing requests, such as Google's token endpoint. */
  readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
  /** The User ids in `OPERATOR_USER_IDS`. None by default. */
  readonly operators?: readonly string[];
  /** Seals Invite links. The test key by default. */
  readonly inviteSeal?: Layer.Layer<InviteSeal.InviteSeal> | undefined;
}

/** The Worker's HTTP app over an in-memory D1, with fakes for the outside world. */
export const makeApp = (options: AppOptions = {}) => {
  const database = makeDatabase();

  // One stand-in VenueObject per Venue id, as `getByName` gives on Cloudflare.
  const venueObjects = new Map<string, VenueObjectStandIn>();

  const venueObject = (venueId: string) => {
    const existing = venueObjects.get(venueId);

    if (existing !== undefined) {
      return existing;
    }

    const created = makeVenueObject(database);
    venueObjects.set(venueId, created);

    return created;
  };

  // What the operator page sent to `qulo-events`, as the queue would carry
  // it. While `replayOutage.sends` is true, the queue refuses.
  const replays: MessageBody[] = [];
  const replayOutage = { sends: false };

  // Venues whose VenueObject a test made unreachable: leaving one dies, as a
  // failed RPC does in the Worker.
  const unreachable = new Set<string>();

  const app = Layer.merge(
    HttpApiBuilder.layer(Api),
    BoardLive.layer.pipe(
      Layer.provide(
        Layer.succeed(BoardLive.BoardSockets)({
          // Where Cloudflare would upgrade to a WebSocket, answer 200: the
          // socket is the stand-in object's, in `venueObject(id).sockets`.
          open: ({ venueId, userId }) =>
            Effect.promise(
              async () =>
                await venueObject(venueId).watch(
                  new WatchBoard({ venueId, actorId: userId })
                )
            ).pipe(
              Effect.map((outcome) => {
                if ("socket" in outcome) {
                  return HttpServerResponse.text("open");
                }

                return outcome.refused === "VenueGone"
                  ? HttpServerResponse.text("Not found.", { status: 404 })
                  : HttpServerResponse.text("Not allowed.", { status: 403 });
              })
            ),
        })
      )
    )
  ).pipe(
    Layer.provide(SystemStub),
    Layer.provide(Venues.layer({ appUrl })),
    Layer.provide([
      Account.layer,
      Demo.layer.pipe(Layer.provide(Visitors.layer)),
      Receipts.layer,
    ]),
    Layer.provide(
      Operator.layer.pipe(
        Layer.provide([
          Operator.operators(options.operators ?? []),
          Layer.succeed(Operator.EventReplays)({
            send: (body) =>
              replayOutage.sends
                ? Effect.fail(new ReplayFailed())
                : Effect.sync(() => {
                    replays.push(structuredClone(body));
                  }),
          }),
        ])
      )
    ),
    // Packages and the Menu.
    Layer.provide([
      Packages.layer.pipe(
        Layer.provide(
          Layer.succeed(Packages.PackageCommands)({
            listPackages: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).listPackages(request)
              ).pipe(Effect.flatMap(PackagesOutcome.from)),
            savePackage: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).savePackage(command)
              ).pipe(Effect.flatMap(SavedPackageOutcome.from)),
            archivePackage: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).archivePackage(command)
              ).pipe(Effect.flatMap(ArchivedPackageOutcome.from)),
          })
        )
      ),
      Menu.layer.pipe(
        Layer.provide(
          Layer.succeed(Menu.MenuCommands)({
            listMenu: (request) =>
              Effect.promise(
                async () => await venueObject(request.venueId).listMenu(request)
              ).pipe(Effect.flatMap(MenuOutcome.from)),
            saveMenuCategory: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).saveMenuCategory(command)
              ).pipe(Effect.flatMap(SavedMenuCategoryOutcome.from)),
            archiveMenuCategory: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).archiveMenuCategory(
                    command
                  )
              ).pipe(Effect.flatMap(ArchivedMenuCategoryOutcome.from)),
            reorderMenuCategories: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).reorderMenuCategories(
                    command
                  )
              ).pipe(Effect.flatMap(OrderedMenuCategoriesOutcome.from)),
            saveMenuItem: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).saveMenuItem(command)
              ).pipe(Effect.flatMap(SavedMenuItemOutcome.from)),
            archiveMenuItem: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).archiveMenuItem(command)
              ).pipe(Effect.flatMap(ArchivedMenuItemOutcome.from)),
            reorderMenuItems: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).reorderMenuItems(command)
              ).pipe(Effect.flatMap(OrderedMenuItemsOutcome.from)),
            setMenuItemAvailability: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).setMenuItemAvailability(
                    command
                  )
              ).pipe(Effect.flatMap(SavedMenuItemOutcome.from)),
          })
        )
      ),
    ]),
    Layer.provide(Rates.layer),
    Layer.provide(
      Layer.succeed(Rates.RateCommands)({
        listRates: (request) =>
          Effect.promise(
            async () => await venueObject(request.venueId).listRates(request)
          ).pipe(Effect.flatMap(RatesOutcome.from)),
        saveRateRules: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).saveRateRules(command)
          ).pipe(Effect.flatMap(SavedRatesOutcome.from)),
        saveSpecialDate: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).saveSpecialDate(command)
          ).pipe(Effect.flatMap(SavedRatesOutcome.from)),
        removeSpecialDate: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).removeSpecialDate(command)
          ).pipe(Effect.flatMap(SavedRatesOutcome.from)),
      })
    ),
    // The Board and its Reserved flags.
    Layer.provide([
      Sessions.layer.pipe(
        Layer.provide(
          Layer.succeed(Sessions.SessionCommands)({
            readBoard: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).readBoard(request)
              ).pipe(Effect.flatMap(BoardOutcome.fromEncoded)),
            startSession: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).startSession(command)
              ).pipe(Effect.flatMap(StartedSessionOutcome.from)),
            moveSession: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).moveSession(command)
              ).pipe(Effect.flatMap(MovedSessionOutcome.from)),
            stopSession: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).stopSession(command)
              ).pipe(Effect.flatMap(StoppedSessionOutcome.from)),
            readSessionTimes: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).readSessionTimes(request)
              ).pipe(Effect.flatMap(SessionTimesOutcome.from)),
            overrideSessionTimes: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).overrideSessionTimes(
                    command
                  )
              ).pipe(Effect.flatMap(SessionTimesOutcome.from)),
          })
        )
      ),
      Reservations.layer.pipe(
        Layer.provide(
          Layer.succeed(Reservations.ReservationCommands)({
            reserveTable: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).reserveTable(command)
              ).pipe(Effect.flatMap(ReservedTableOutcome.from)),
            clearReservation: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).clearReservation(command)
              ).pipe(Effect.flatMap(ClearedReservationOutcome.from)),
          })
        )
      ),
      Orders.layer.pipe(
        Layer.provide(
          Layer.succeed(Orders.OrderCommands)({
            readSessionOrders: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).readSessionOrders(request)
              ).pipe(Effect.flatMap(BillOrdersOutcome.from)),
            addOrder: (command) =>
              Effect.promise(
                async () => await venueObject(command.venueId).addOrder(command)
              ).pipe(Effect.flatMap(BillOrdersOutcome.from)),
            voidOrder: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).voidOrder(command)
              ).pipe(Effect.flatMap(BillOrdersOutcome.from)),
            readCounterSaleOrders: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).readCounterSaleOrders(
                    request
                  )
              ).pipe(Effect.flatMap(BillOrdersOutcome.from)),
            addCounterSaleOrder: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).addCounterSaleOrder(
                    command
                  )
              ).pipe(Effect.flatMap(BillOrdersOutcome.from)),
          })
        )
      ),
      Bills.layer.pipe(
        Layer.provide(
          Layer.succeed(Bills.BillCommands)({
            readSessionBill: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).readSessionBill(request)
              ).pipe(Effect.flatMap(BillViewOutcome.from)),
            readCounterSaleBill: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).readCounterSaleBill(
                    request
                  )
              ).pipe(Effect.flatMap(BillViewOutcome.from)),
            applyDiscount: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).applyDiscount(command)
              ).pipe(Effect.flatMap(BillViewOutcome.from)),
            overrideOrder: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).overrideOrder(command)
              ).pipe(Effect.flatMap(BillViewOutcome.from)),
            overrideLine: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).overrideLine(command)
              ).pipe(Effect.flatMap(BillViewOutcome.from)),
            payBill: (command) =>
              Effect.promise(
                async () => await venueObject(command.venueId).payBill(command)
              ).pipe(Effect.flatMap(BillViewOutcome.from)),
          })
        )
      ),
      BalancesOwed.layer.pipe(
        Layer.provide(
          Layer.succeed(BalancesOwed.BalanceOwedCommands)({
            listBalancesOwed: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).listBalancesOwed(request)
              ).pipe(Effect.flatMap(BalancesOwedOutcome.from)),
            collectBalanceOwed: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).collectBalanceOwed(command)
              ).pipe(Effect.flatMap(BalanceOwedOutcome.from)),
            writeOffBalanceOwed: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).writeOffBalanceOwed(
                    command
                  )
              ).pipe(Effect.flatMap(BalanceOwedOutcome.from)),
          })
        )
      ),
      Reports.layer.pipe(
        Layer.provide(
          Layer.succeed(Reports.ReportCommands)({
            readReportDays: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).readReportDays(request)
              ).pipe(Effect.flatMap(ReportDaysOutcome.from)),
          })
        )
      ),
      Corrections.layer.pipe(
        Layer.provide(
          Layer.succeed(Corrections.CorrectionCommands)({
            listPaidBills: (request) =>
              Effect.promise(
                async () =>
                  await venueObject(request.venueId).listPaidBills(request)
              ).pipe(Effect.flatMap(PaidBillsOutcome.from)),
            correctBill: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).correctBill(command)
              ).pipe(Effect.flatMap(CorrectedBillOutcome.from)),
          })
        )
      ),
      CounterSales.layer.pipe(
        Layer.provide(
          Layer.succeed(CounterSales.CounterSaleCommands)({
            startCounterSale: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).startCounterSale(command)
              ).pipe(Effect.flatMap(StartedCounterSaleOutcome.from)),
            cancelCounterSale: (command) =>
              Effect.promise(
                async () =>
                  await venueObject(command.venueId).cancelCounterSale(command)
              ).pipe(Effect.flatMap(CancelledCounterSaleOutcome.from)),
          })
        )
      ),
    ]),
    Layer.provide(Tables.layer),
    Layer.provide(
      Layer.succeed(Tables.TableCommands)({
        listTables: (request) =>
          Effect.promise(
            async () => await venueObject(request.venueId).listTables(request)
          ).pipe(Effect.flatMap(TablesOutcome.from)),
        saveTableType: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).saveTableType(command)
          ).pipe(Effect.flatMap(SavedTableTypeOutcome.from)),
        archiveTableType: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).archiveTableType(command)
          ).pipe(Effect.flatMap(ArchivedTableTypeOutcome.from)),
        saveTable: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).saveTable(command)
          ).pipe(Effect.flatMap(SavedTableOutcome.from)),
        archiveTable: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).archiveTable(command)
          ).pipe(Effect.flatMap(ArchivedTableOutcome.from)),
        reorderTables: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).reorderTables(command)
          ).pipe(Effect.flatMap(OrderedTablesOutcome.from)),
      })
    ),
    Layer.provide(
      Layer.succeed(Venues.VenueCommands)({
        createDemoVenue: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).createDemoVenue(command)
          ),
        createVenue: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).createVenue(command)
          ),
        getSettings: (request) =>
          Effect.promise(
            async () => await venueObject(request.venueId).getSettings(request)
          ).pipe(Effect.flatMap(fromSettingsOutcome)),
        changeSettings: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).changeSettings(command)
          ).pipe(Effect.flatMap(fromSettingsOutcome)),
        inviteMember: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).inviteMember(command)
          ).pipe(Effect.flatMap(InvitedOutcome.from)),
        listInvites: (request) =>
          Effect.promise(
            async () => await venueObject(request.venueId).listInvites(request)
          ).pipe(Effect.flatMap(PendingInvitesOutcome.from)),
        revokeInvite: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).revokeInvite(command)
          ).pipe(Effect.flatMap(RevokedOutcome.from)),
        previewInvite: (request) =>
          Effect.promise(
            async () =>
              await venueObject(request.venueId).previewInvite(request)
          ).pipe(Effect.flatMap(PreviewOutcome.from)),
        acceptInvite: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).acceptInvite(command)
          ).pipe(Effect.flatMap(JoinedOutcome.from)),
        listRoles: (request) =>
          Effect.promise(
            async () => await venueObject(request.venueId).listRoles(request)
          ).pipe(Effect.flatMap(RolesOutcome.from)),
        saveRole: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).saveRole(command)
          ).pipe(Effect.flatMap(SavedRoleOutcome.from)),
        deleteRole: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).deleteRole(command)
          ).pipe(Effect.flatMap(DeletedRoleOutcome.from)),
        listMembers: (request) =>
          Effect.promise(
            async () => await venueObject(request.venueId).listMembers(request)
          ).pipe(Effect.flatMap(MembersOutcome.from)),
        changeMemberRole: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).changeMemberRole(command)
          ).pipe(Effect.flatMap(MemberOutcome.from)),
        removeMember: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).removeMember(command)
          ).pipe(Effect.flatMap(MemberOutcome.from)),
        leaveVenue: (command) =>
          unreachable.has(command.venueId)
            ? Effect.die(new Error("The VenueObject is unreachable"))
            : Effect.promise(
                async () =>
                  await venueObject(command.venueId).leaveVenue(command)
              ).pipe(Effect.flatMap(MemberOutcome.from)),
        deleteVenue: (command) =>
          Effect.promise(
            async () => await venueObject(command.venueId).deleteVenue(command)
          ).pipe(Effect.flatMap(DeletedVenueOutcome.from)),
        handOverOwner: (command) =>
          Effect.promise(
            async () =>
              await venueObject(command.venueId).handOverOwner(command)
          ).pipe(Effect.flatMap(MemberOutcome.from)),
      })
    ),
    Layer.provide(
      Auth.layer({
        magicLinks: { appUrl },
        google: Option.fromNullishOr(options.google),
      })
    ),
    Layer.provide([
      options.mailer ?? Mailer.memory().layer,
      options.inviteSeal ?? testInviteSeal,
    ]),
    Layer.provide(Guard.layer),
    Layer.provide(Turnstile.layer(Option.fromNullishOr(options.turnstile))),
    Layer.provide(RateLimiter.memory(options.perAddress ?? 100)),
    Layer.provide(options.httpClient ?? FetchHttpClient.layer),
    Layer.provide([
      HttpPlatform.layer,
      Etag.layer,
      SecureRandom.layerWebCrypto,
      Digest.layerWebCrypto,
    ]),
    Layer.provide([FileSystem.layerNoop({}), Path.layer]),
    Layer.provide(database.layer)
  );

  // Each request's log line, as the Worker writes it.
  const logLines: WideEvent.Line[] = [];

  const { handler, dispose } = HttpRouter.toWebHandler(app, {
    disableLogger: true,
    middleware: (httpEffect) =>
      WideEvent.http(httpEffect).pipe(
        Effect.provideService(WideEvent.CurrentSink, (level, line) => {
          logLines.push({ level, line });
        })
      ),
  });

  disposers.push(dispose);

  const call = async (
    path: string | URL,
    init: {
      readonly body?: unknown;
      readonly cookie?: string;
      readonly ip?: string;
      /** POST when there is a body, else GET. */
      readonly method?: "GET" | "POST" | "PUT" | "DELETE";
    } = {}
  ) => {
    const headers = new Headers({ "content-type": "application/json" });

    if (init.ip !== undefined) {
      headers.set("cf-connecting-ip", init.ip);
    }

    if (init.cookie !== undefined) {
      headers.set("cookie", init.cookie);
    }

    const url = new URL(path, appUrl);

    const request =
      init.body === undefined
        ? new Request(url, { method: init.method ?? "GET", headers })
        : new Request(url, {
            method: init.method ?? "POST",
            headers,
            body: JSON.stringify(init.body),
          });

    return await handler(request);
  };

  /**
   * Opens the live Board as a browser does: a WebSocket handshake from a page
   * on the app, with the auth session cookie if given.
   */
  const openBoard = async (
    venueId: string,
    init: { readonly cookie?: string; readonly origin?: string } = {}
  ) => {
    const headers = new Headers({
      host: appUrl.host,
      origin: init.origin ?? appUrl.origin,
      upgrade: "websocket",
      connection: "Upgrade",
    });

    if (init.cookie !== undefined) {
      headers.set("cookie", init.cookie);
    }

    return await handler(
      new Request(new URL(`/api/venues/${venueId}/board/live`, appUrl), {
        headers,
      })
    );
  };

  return {
    call,
    openBoard,
    logLines,
    sqlite: database.sqlite,
    d1Outage: database.outage,
    holdNextD1Batch: database.holdNextBatch,
    venueObject,
    unreachable,
    /** The in-memory D1, for a queue consumer over the same rows. */
    database,
    replays,
    replayOutage,
  };
};

export type App = ReturnType<typeof makeApp>;

/** The `name=value` part of the response's cookie. */
export const cookieFrom = (response: Response) =>
  (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
