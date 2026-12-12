import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import { ReplayFailed } from "@qulo/api";
import { Venue } from "@qulo/domain";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Headers from "effect/http/Headers";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as Guard from "./abuse/guard.ts";
import { RateLimiter } from "./abuse/rate-limiter.ts";
import * as Turnstile from "./abuse/turnstile.ts";
import * as Account from "./account/http.ts";
import * as Api from "./api.ts";
import * as Auth from "./auth/auth.ts";
import { sweepDeletedVenues } from "./cleanup/sweep.ts";
import { Database } from "./database.ts";
import * as DemoExpiry from "./demo/expiry.ts";
import * as Demo from "./demo/http.ts";
import * as Visitors from "./demo/visitors.ts";
import * as Consumer from "./events/consumer.ts";
import * as FailedMessages from "./events/failed-messages.ts";
import * as Handlers from "./events/handlers.ts";
import { DeadEvents, Events } from "./events/queues.ts";
import * as Resend from "./events/resend.ts";
import * as Mailer from "./mail/mailer.ts";
import * as Operator from "./operator/http.ts";
import * as Receipts from "./receipts/http.ts";
import * as Reports from "./reports/http.ts";
import {
  BalanceOwedOutcome,
  BalancesOwedOutcome,
  CollectBalanceOwed,
  ListBalancesOwed,
  WriteOffBalanceOwed,
} from "./venue/balance-owed-commands.ts";
import * as BalancesOwed from "./venue/balance-owed-http.ts";
import {
  ApplyDiscount,
  BillViewOutcome,
  OverrideLine,
  OverrideOrder,
  PayBill,
  ReadCounterSaleBill,
  ReadSessionBill,
} from "./venue/bill-commands.ts";
import * as Bills from "./venue/bill-http.ts";
import { boardWatcherHeader } from "./venue/board-feed.ts";
import * as BoardLive from "./venue/board-live-http.ts";
import {
  ChangeSettings,
  CreateVenue,
  fromSettingsOutcome,
  ReadSettings,
} from "./venue/commands.ts";
import {
  CorrectBill,
  CorrectedBillOutcome,
  ListPaidBills,
  PaidBillsOutcome,
} from "./venue/correction-commands.ts";
import * as Corrections from "./venue/correction-http.ts";
import {
  CancelCounterSale,
  CancelledCounterSaleOutcome,
  StartCounterSale,
  StartedCounterSaleOutcome,
} from "./venue/counter-sale-commands.ts";
import * as CounterSales from "./venue/counter-sale-http.ts";
import {
  DeletedVenueOutcome,
  DeleteVenue,
  DemoVenueExpiry,
  ExpireDemoVenue,
} from "./venue/delete-venue.ts";
import { CreateDemoVenue, DemoVenueSeeded } from "./venue/demo-commands.ts";
import * as Venues from "./venue/http.ts";
import {
  AcceptInvite,
  InvitedOutcome,
  InviteMember,
  JoinedOutcome,
  ListInvites,
  PendingInvitesOutcome,
  PreviewInvite,
  PreviewOutcome,
  RevokedOutcome,
  RevokeInvite,
} from "./venue/invite-commands.ts";
import * as InviteSeal from "./venue/invite-seal.ts";
import {
  ChangeMemberRole,
  HandOverOwner,
  LeaveVenue,
  ListMembers,
  MemberOutcome,
  MembersOutcome,
  RemoveMember,
} from "./venue/member-commands.ts";
import {
  ArchivedMenuCategoryOutcome,
  ArchivedMenuItemOutcome,
  ArchiveMenuCategory,
  ArchiveMenuItem,
  ListMenu,
  MenuOutcome,
  OrderedMenuCategoriesOutcome,
  OrderedMenuItemsOutcome,
  ReorderMenuCategories,
  ReorderMenuItems,
  SavedMenuCategoryOutcome,
  SavedMenuItemOutcome,
  SaveMenuCategory,
  SaveMenuItem,
  SetMenuItemAvailability,
} from "./venue/menu-commands.ts";
import * as Menu from "./venue/menu-http.ts";
import {
  AddCounterSaleOrder,
  AddOrder,
  BillOrdersOutcome,
  ReadCounterSaleOrders,
  ReadSessionOrders,
  VoidOrder,
} from "./venue/order-commands.ts";
import * as Orders from "./venue/order-http.ts";
import {
  ArchivedPackageOutcome,
  ArchivePackage,
  ListPackages,
  PackagesOutcome,
  SavedPackageOutcome,
  SavePackage,
} from "./venue/package-commands.ts";
import * as Packages from "./venue/package-http.ts";
import {
  ListRates,
  RatesOutcome,
  RemoveSpecialDate,
  SavedRatesOutcome,
  SaveRateRules,
  SaveSpecialDate,
} from "./venue/rate-commands.ts";
import * as Rates from "./venue/rate-http.ts";
import { ReadReportDays, ReportDaysOutcome } from "./venue/report-commands.ts";
import {
  ClearedReservationOutcome,
  ClearReservation,
  ReservedTableOutcome,
  ReserveTable,
} from "./venue/reservation-commands.ts";
import * as Reservations from "./venue/reservation-http.ts";
import {
  DeletedRoleOutcome,
  DeleteRole,
  ListRoles,
  RolesOutcome,
  SavedRoleOutcome,
  SaveRole,
} from "./venue/role-commands.ts";
import {
  BoardOutcome,
  MovedSessionOutcome,
  MoveSession,
  OverrideSessionTimes,
  ReadBoard,
  ReadSessionTimes,
  SessionTimesOutcome,
  StartedSessionOutcome,
  StartSession,
  StoppedSessionOutcome,
  StopSession,
} from "./venue/session-commands.ts";
import * as Sessions from "./venue/session-http.ts";
import {
  ArchivedTableOutcome,
  ArchivedTableTypeOutcome,
  ArchiveTable,
  ArchiveTableType,
  ListTables,
  OrderedTablesOutcome,
  ReorderTables,
  SavedTableOutcome,
  SavedTableTypeOutcome,
  SaveTable,
  SaveTableType,
  TablesOutcome,
} from "./venue/table-commands.ts";
import * as Tables from "./venue/table-http.ts";
import { VenueObject } from "./venue/venue-object.ts";
import * as WideEvent from "./wide-event.ts";

/** The Venue that `/api/health` pings. It never holds real data. */
const healthVenue = "health";

export default Cloudflare.Worker(
  "Worker",
  {
    main: import.meta.url,
    dev: {
      port: 3200,
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
        persist: true,
        invocationLogs: true,
      },
    },
    compatibility: {
      date: "2026-08-04",
    },
    workersDev: {
      enabled: false,
      previewsEnabled: false,
    },
    domain: {
      name: "qulo.ahargunyllib.dev",
    },
    // The web app, built by `vp run build` in apps/web before deploy and dev.
    // `/api/*` runs the Worker first; any other path that is not a file gets
    // the app's index.html, and the app routes on the client.
    assets: {
      directory: "../web/dist",
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
  },
  Effect.gen(function* () {
    const d1 = yield* Cloudflare.D1.QueryDatabase(Database);
    const venues = yield* VenueObject;
    const events = yield* Events;
    const deadEvents = yield* DeadEvents;
    const authOptions = yield* Auth.config;
    const mailerOptions = yield* Mailer.config;
    const turnstileKeys = yield* Turnstile.config;
    const operatorIds = yield* Operator.config;
    const inviteTokenKey = yield* InviteSeal.config;
    // The operator page sends a dead letter to `qulo-events` again.
    const replayQueue = yield* Cloudflare.Queues.WriteQueue(Events);

    // Requests per address per minute, for each guarded action (send magic
    // link, create demo venue). Cloudflare counts per location, so it's a soft limit.
    const perAddress = yield* Cloudflare.RateLimit("PER_ADDRESS", {
      namespaceId: 1001,
      simple: { limit: 5, period: 60 },
    });

    // The D1 client every path uses, with snake_case columns in SQL.
    const sqlLayer = SQL.D1Layer(d1, {
      transformQueryNames: Str.camelToSnake,
      transformResultNames: Str.snakeToCamel,
    });

    // Seals Invite links for `MemberInvited.v2`, and opens them to email.
    const inviteSeal = InviteSeal.layer(inviteTokenKey);

    // Passes each Event to the Handlers that want it, and stores dead letters.
    yield* Consumer.consume(
      events,
      deadEvents,
      Layer.mergeAll(
        Handlers.layer({ appUrl: authOptions.magicLinks.appUrl }),
        FailedMessages.layer
      ).pipe(
        Layer.provide([
          Mailer.resend(mailerOptions).pipe(
            Layer.provide(FetchHttpClient.layer)
          ),
          inviteSeal,
        ]),
        Layer.provideMerge(sqlLayer),
        Layer.provide(Digest.layerWebCrypto)
      )
    );

    // One cron for every job: an account has 5 Cron Triggers. Resends the
    // Events an alarm missed, waking only the Venues D1 lists, sweeps the
    // rows of deleted Venues a few at a time, and deletes expired Demo
    // venues with their visitors.
    yield* Cloudflare.Workers.cron(Resend.resendSchedule, () =>
      WideEvent.job(
        "cron",
        {},
        Effect.all(
          [
            Resend.resendMissed().pipe(
              Effect.provideService(Resend.VenueOutboxes, {
                resend: (venueId) =>
                  venues
                    .getByName(venueId)
                    .resendEvents({ venueId })
                    .pipe(Effect.orDie),
              }),
              Effect.catchCause((cause) =>
                Effect.logError("Resending missed Events failed", cause)
              )
            ),
            sweepDeletedVenues().pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Sweeping deleted Venues failed", cause)
              )
            ),
            DemoExpiry.expireDemoVenues().pipe(
              Effect.provideService(DemoExpiry.DemoVenues, {
                expire: (command) =>
                  venues
                    .getByName(command.venueId)
                    .expireDemoVenue(
                      Schema.encodeSync(ExpireDemoVenue)(command)
                    )
                    .pipe(
                      Effect.flatMap(
                        Schema.decodeUnknownEffect(DemoVenueExpiry)
                      ),
                      Effect.orDie
                    ),
              }),
              Effect.provide(SecureRandom.layerWebCrypto),
              Effect.catchCause((cause) =>
                Effect.logError("Expiring Demo venues failed", cause)
              )
            ),
          ],
          { concurrency: 3, discard: true }
        ).pipe(Effect.provide(sqlLayer))
      )
    );

    return {
      // One log line per request. See "Observability" in docs/architecture.md.
      fetch: WideEvent.http(
        yield* HttpRouter.toHttpEffect(
          Layer.merge(
            Api.layer,
            BoardLive.layer.pipe(
              Layer.provide(
                Layer.succeed(BoardLive.BoardSockets)({
                  open: ({ venueId, userId }, request) =>
                    venues
                      .getByName(venueId)
                      .fetch(
                        // Set here, over anything the browser sent: only the
                        // Worker names the watcher.
                        request.modify({
                          headers: Headers.set(
                            request.headers,
                            boardWatcherHeader,
                            userId
                          ),
                        })
                      )
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logError(
                            "Opening a Board socket failed",
                            cause
                          ).pipe(
                            Effect.as(
                              HttpServerResponse.text("Try again.", {
                                status: 503,
                              })
                            )
                          )
                        )
                      ),
                })
              )
            )
          ).pipe(
            Layer.provide(
              Layer.succeed(Api.VenuePing)(() =>
                venues.getByName(healthVenue).ping()
              )
            ),
            Layer.provide(
              Venues.layer({ appUrl: authOptions.magicLinks.appUrl })
            ),
            Layer.provide([
              Account.layer,
              Demo.layer.pipe(Layer.provide(Visitors.layer)),
              Receipts.layer,
              Operator.layer.pipe(
                Layer.provide([
                  Operator.operators(operatorIds),
                  Layer.succeed(Operator.EventReplays)({
                    send: (body) =>
                      replayQueue.send(body, { contentType: "json" }).pipe(
                        // The binding reads the Worker's env, so the context is only a type.
                        Effect.provide(RuntimeContext.phantom),
                        Effect.tapError((error) =>
                          Effect.logError("The queue refused a replay", error)
                        ),
                        Effect.mapError(() => new ReplayFailed())
                      ),
                  }),
                ])
              ),
            ]),
            Layer.provide(Packages.layer),
            Layer.provide(
              Layer.succeed(Packages.PackageCommands)({
                listPackages: (request) =>
                  venues
                    .getByName(request.venueId)
                    .listPackages(Schema.encodeSync(ListPackages)(request))
                    .pipe(Effect.orDie, Effect.flatMap(PackagesOutcome.from)),
                savePackage: (command) =>
                  venues
                    .getByName(command.venueId)
                    .savePackage(Schema.encodeSync(SavePackage)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(SavedPackageOutcome.from)
                    ),
                archivePackage: (command) =>
                  venues
                    .getByName(command.venueId)
                    .archivePackage(Schema.encodeSync(ArchivePackage)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(ArchivedPackageOutcome.from)
                    ),
              })
            ),
            Layer.provide(Menu.layer),
            Layer.provide(
              Layer.succeed(Menu.MenuCommands)({
                listMenu: (request) =>
                  venues
                    .getByName(request.venueId)
                    .listMenu(Schema.encodeSync(ListMenu)(request))
                    .pipe(Effect.orDie, Effect.flatMap(MenuOutcome.from)),
                saveMenuCategory: (command) =>
                  venues
                    .getByName(command.venueId)
                    .saveMenuCategory(
                      Schema.encodeSync(SaveMenuCategory)(command)
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(SavedMenuCategoryOutcome.from)
                    ),
                archiveMenuCategory: (command) =>
                  venues
                    .getByName(command.venueId)
                    .archiveMenuCategory(
                      Schema.encodeSync(ArchiveMenuCategory)(command)
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(ArchivedMenuCategoryOutcome.from)
                    ),
                reorderMenuCategories: (command) =>
                  venues
                    .getByName(command.venueId)
                    .reorderMenuCategories(
                      Schema.encodeSync(ReorderMenuCategories)(command)
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(OrderedMenuCategoriesOutcome.from)
                    ),
                saveMenuItem: (command) =>
                  venues
                    .getByName(command.venueId)
                    .saveMenuItem(Schema.encodeSync(SaveMenuItem)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(SavedMenuItemOutcome.from)
                    ),
                archiveMenuItem: (command) =>
                  venues
                    .getByName(command.venueId)
                    .archiveMenuItem(
                      Schema.encodeSync(ArchiveMenuItem)(command)
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(ArchivedMenuItemOutcome.from)
                    ),
                reorderMenuItems: (command) =>
                  venues
                    .getByName(command.venueId)
                    .reorderMenuItems(
                      Schema.encodeSync(ReorderMenuItems)(command)
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(OrderedMenuItemsOutcome.from)
                    ),
                setMenuItemAvailability: (command) =>
                  venues
                    .getByName(command.venueId)
                    .setMenuItemAvailability(
                      Schema.encodeSync(SetMenuItemAvailability)(command)
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(SavedMenuItemOutcome.from)
                    ),
              })
            ),
            Layer.provide(Rates.layer),
            Layer.provide(
              Layer.succeed(Rates.RateCommands)({
                listRates: (request) =>
                  venues
                    .getByName(request.venueId)
                    .listRates(Schema.encodeSync(ListRates)(request))
                    .pipe(Effect.orDie, Effect.flatMap(RatesOutcome.from)),
                saveRateRules: (command) =>
                  venues
                    .getByName(command.venueId)
                    .saveRateRules(Schema.encodeSync(SaveRateRules)(command))
                    .pipe(Effect.orDie, Effect.flatMap(SavedRatesOutcome.from)),
                saveSpecialDate: (command) =>
                  venues
                    .getByName(command.venueId)
                    .saveSpecialDate(
                      Schema.encodeSync(SaveSpecialDate)(command)
                    )
                    .pipe(Effect.orDie, Effect.flatMap(SavedRatesOutcome.from)),
                removeSpecialDate: (command) =>
                  venues
                    .getByName(command.venueId)
                    .removeSpecialDate(
                      Schema.encodeSync(RemoveSpecialDate)(command)
                    )
                    .pipe(Effect.orDie, Effect.flatMap(SavedRatesOutcome.from)),
              })
            ),
            // The Board and its Reserved flags.
            Layer.provide([
              Sessions.layer.pipe(
                Layer.provide(
                  Layer.succeed(Sessions.SessionCommands)({
                    readBoard: (request) =>
                      venues
                        .getByName(request.venueId)
                        .readBoard(Schema.encodeSync(ReadBoard)(request))
                        .pipe(Effect.orDie, Effect.flatMap(BoardOutcome.from)),
                    startSession: (command) =>
                      venues
                        .getByName(command.venueId)
                        .startSession(Schema.encodeSync(StartSession)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(StartedSessionOutcome.from)
                        ),
                    moveSession: (command) =>
                      venues
                        .getByName(command.venueId)
                        .moveSession(Schema.encodeSync(MoveSession)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(MovedSessionOutcome.from)
                        ),
                    stopSession: (command) =>
                      venues
                        .getByName(command.venueId)
                        .stopSession(Schema.encodeSync(StopSession)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(StoppedSessionOutcome.from)
                        ),
                    readSessionTimes: (request) =>
                      venues
                        .getByName(request.venueId)
                        .readSessionTimes(
                          Schema.encodeSync(ReadSessionTimes)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(SessionTimesOutcome.from)
                        ),
                    overrideSessionTimes: (command) =>
                      venues
                        .getByName(command.venueId)
                        .overrideSessionTimes(
                          Schema.encodeSync(OverrideSessionTimes)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(SessionTimesOutcome.from)
                        ),
                  })
                )
              ),
              Reservations.layer.pipe(
                Layer.provide(
                  Layer.succeed(Reservations.ReservationCommands)({
                    reserveTable: (command) =>
                      venues
                        .getByName(command.venueId)
                        .reserveTable(Schema.encodeSync(ReserveTable)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(ReservedTableOutcome.from)
                        ),
                    clearReservation: (command) =>
                      venues
                        .getByName(command.venueId)
                        .clearReservation(
                          Schema.encodeSync(ClearReservation)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(ClearedReservationOutcome.from)
                        ),
                  })
                )
              ),
              Orders.layer.pipe(
                Layer.provide(
                  Layer.succeed(Orders.OrderCommands)({
                    readSessionOrders: (request) =>
                      venues
                        .getByName(request.venueId)
                        .readSessionOrders(
                          Schema.encodeSync(ReadSessionOrders)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillOrdersOutcome.from)
                        ),
                    addOrder: (command) =>
                      venues
                        .getByName(command.venueId)
                        .addOrder(Schema.encodeSync(AddOrder)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillOrdersOutcome.from)
                        ),
                    voidOrder: (command) =>
                      venues
                        .getByName(command.venueId)
                        .voidOrder(Schema.encodeSync(VoidOrder)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillOrdersOutcome.from)
                        ),
                    readCounterSaleOrders: (request) =>
                      venues
                        .getByName(request.venueId)
                        .readCounterSaleOrders(
                          Schema.encodeSync(ReadCounterSaleOrders)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillOrdersOutcome.from)
                        ),
                    addCounterSaleOrder: (command) =>
                      venues
                        .getByName(command.venueId)
                        .addCounterSaleOrder(
                          Schema.encodeSync(AddCounterSaleOrder)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillOrdersOutcome.from)
                        ),
                  })
                )
              ),
              Bills.layer.pipe(
                Layer.provide(
                  Layer.succeed(Bills.BillCommands)({
                    readSessionBill: (request) =>
                      venues
                        .getByName(request.venueId)
                        .readSessionBill(
                          Schema.encodeSync(ReadSessionBill)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillViewOutcome.from)
                        ),
                    readCounterSaleBill: (request) =>
                      venues
                        .getByName(request.venueId)
                        .readCounterSaleBill(
                          Schema.encodeSync(ReadCounterSaleBill)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillViewOutcome.from)
                        ),
                    applyDiscount: (command) =>
                      venues
                        .getByName(command.venueId)
                        .applyDiscount(
                          Schema.encodeSync(ApplyDiscount)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillViewOutcome.from)
                        ),
                    overrideOrder: (command) =>
                      venues
                        .getByName(command.venueId)
                        .overrideOrder(
                          Schema.encodeSync(OverrideOrder)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillViewOutcome.from)
                        ),
                    overrideLine: (command) =>
                      venues
                        .getByName(command.venueId)
                        .overrideLine(Schema.encodeSync(OverrideLine)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillViewOutcome.from)
                        ),
                    payBill: (command) =>
                      venues
                        .getByName(command.venueId)
                        .payBill(Schema.encodeSync(PayBill)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BillViewOutcome.from)
                        ),
                  })
                )
              ),
              BalancesOwed.layer.pipe(
                Layer.provide(
                  Layer.succeed(BalancesOwed.BalanceOwedCommands)({
                    listBalancesOwed: (request) =>
                      venues
                        .getByName(request.venueId)
                        .listBalancesOwed(
                          Schema.encodeSync(ListBalancesOwed)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BalancesOwedOutcome.from)
                        ),
                    collectBalanceOwed: (command) =>
                      venues
                        .getByName(command.venueId)
                        .collectBalanceOwed(
                          Schema.encodeSync(CollectBalanceOwed)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BalanceOwedOutcome.from)
                        ),
                    writeOffBalanceOwed: (command) =>
                      venues
                        .getByName(command.venueId)
                        .writeOffBalanceOwed(
                          Schema.encodeSync(WriteOffBalanceOwed)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(BalanceOwedOutcome.from)
                        ),
                  })
                )
              ),
              Reports.layer.pipe(
                Layer.provide(
                  Layer.succeed(Reports.ReportCommands)({
                    readReportDays: (request) =>
                      venues
                        .getByName(request.venueId)
                        .readReportDays(
                          Schema.encodeSync(ReadReportDays)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(ReportDaysOutcome.from)
                        ),
                  })
                )
              ),
              Corrections.layer.pipe(
                Layer.provide(
                  Layer.succeed(Corrections.CorrectionCommands)({
                    listPaidBills: (request) =>
                      venues
                        .getByName(request.venueId)
                        .listPaidBills(
                          Schema.encodeSync(ListPaidBills)(request)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(PaidBillsOutcome.from)
                        ),
                    correctBill: (command) =>
                      venues
                        .getByName(command.venueId)
                        .correctBill(Schema.encodeSync(CorrectBill)(command))
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(CorrectedBillOutcome.from)
                        ),
                  })
                )
              ),
              CounterSales.layer.pipe(
                Layer.provide(
                  Layer.succeed(CounterSales.CounterSaleCommands)({
                    startCounterSale: (command) =>
                      venues
                        .getByName(command.venueId)
                        .startCounterSale(
                          Schema.encodeSync(StartCounterSale)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(StartedCounterSaleOutcome.from)
                        ),
                    cancelCounterSale: (command) =>
                      venues
                        .getByName(command.venueId)
                        .cancelCounterSale(
                          Schema.encodeSync(CancelCounterSale)(command)
                        )
                        .pipe(
                          Effect.orDie,
                          Effect.flatMap(CancelledCounterSaleOutcome.from)
                        ),
                  })
                )
              ),
            ]),
            Layer.provide(Tables.layer),
            Layer.provide(
              Layer.succeed(Tables.TableCommands)({
                listTables: (request) =>
                  venues
                    .getByName(request.venueId)
                    .listTables(Schema.encodeSync(ListTables)(request))
                    .pipe(Effect.orDie, Effect.flatMap(TablesOutcome.from)),
                saveTableType: (command) =>
                  venues
                    .getByName(command.venueId)
                    .saveTableType(Schema.encodeSync(SaveTableType)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(SavedTableTypeOutcome.from)
                    ),
                archiveTableType: (command) =>
                  venues
                    .getByName(command.venueId)
                    .archiveTableType(
                      Schema.encodeSync(ArchiveTableType)(command)
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(ArchivedTableTypeOutcome.from)
                    ),
                saveTable: (command) =>
                  venues
                    .getByName(command.venueId)
                    .saveTable(Schema.encodeSync(SaveTable)(command))
                    .pipe(Effect.orDie, Effect.flatMap(SavedTableOutcome.from)),
                archiveTable: (command) =>
                  venues
                    .getByName(command.venueId)
                    .archiveTable(Schema.encodeSync(ArchiveTable)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(ArchivedTableOutcome.from)
                    ),
                reorderTables: (command) =>
                  venues
                    .getByName(command.venueId)
                    .reorderTables(Schema.encodeSync(ReorderTables)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(OrderedTablesOutcome.from)
                    ),
              })
            ),
            Layer.provide(
              Layer.succeed(Venues.VenueCommands)({
                createVenue: (command) =>
                  venues
                    .getByName(command.venueId)
                    .createVenue(Schema.encodeSync(CreateVenue)(command))
                    .pipe(
                      Effect.flatMap(Schema.decodeEffect(Venue)),
                      // Create Venue is never refused, so any failure is a bug or an outage.
                      Effect.orDie
                    ),
                createDemoVenue: (command) =>
                  venues
                    .getByName(command.venueId)
                    .createDemoVenue(
                      Schema.encodeSync(CreateDemoVenue)(command)
                    )
                    .pipe(
                      Effect.flatMap(Schema.decodeEffect(DemoVenueSeeded)),
                      // Never refused, so any failure is a bug or an outage.
                      Effect.orDie
                    ),
                getSettings: (request) =>
                  venues
                    .getByName(request.venueId)
                    .getSettings(Schema.encodeSync(ReadSettings)(request))
                    .pipe(Effect.orDie, Effect.flatMap(fromSettingsOutcome)),
                changeSettings: (command) =>
                  venues
                    .getByName(command.venueId)
                    .changeSettings(Schema.encodeSync(ChangeSettings)(command))
                    .pipe(Effect.orDie, Effect.flatMap(fromSettingsOutcome)),
                inviteMember: (command) =>
                  venues
                    .getByName(command.venueId)
                    .inviteMember(Schema.encodeSync(InviteMember)(command))
                    .pipe(Effect.orDie, Effect.flatMap(InvitedOutcome.from)),
                listInvites: (request) =>
                  venues
                    .getByName(request.venueId)
                    .listInvites(Schema.encodeSync(ListInvites)(request))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(PendingInvitesOutcome.from)
                    ),
                revokeInvite: (command) =>
                  venues
                    .getByName(command.venueId)
                    .revokeInvite(Schema.encodeSync(RevokeInvite)(command))
                    .pipe(Effect.orDie, Effect.flatMap(RevokedOutcome.from)),
                previewInvite: (request) =>
                  venues
                    .getByName(request.venueId)
                    .previewInvite(Schema.encodeSync(PreviewInvite)(request))
                    .pipe(Effect.orDie, Effect.flatMap(PreviewOutcome.from)),
                acceptInvite: (command) =>
                  venues
                    .getByName(command.venueId)
                    .acceptInvite(Schema.encodeSync(AcceptInvite)(command))
                    .pipe(Effect.orDie, Effect.flatMap(JoinedOutcome.from)),
                listRoles: (request) =>
                  venues
                    .getByName(request.venueId)
                    .listRoles(Schema.encodeSync(ListRoles)(request))
                    .pipe(Effect.orDie, Effect.flatMap(RolesOutcome.from)),
                saveRole: (command) =>
                  venues
                    .getByName(command.venueId)
                    .saveRole(Schema.encodeSync(SaveRole)(command))
                    .pipe(Effect.orDie, Effect.flatMap(SavedRoleOutcome.from)),
                deleteRole: (command) =>
                  venues
                    .getByName(command.venueId)
                    .deleteRole(Schema.encodeSync(DeleteRole)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(DeletedRoleOutcome.from)
                    ),
                listMembers: (request) =>
                  venues
                    .getByName(request.venueId)
                    .listMembers(Schema.encodeSync(ListMembers)(request))
                    .pipe(Effect.orDie, Effect.flatMap(MembersOutcome.from)),
                changeMemberRole: (command) =>
                  venues
                    .getByName(command.venueId)
                    .changeMemberRole(
                      Schema.encodeSync(ChangeMemberRole)(command)
                    )
                    .pipe(Effect.orDie, Effect.flatMap(MemberOutcome.from)),
                removeMember: (command) =>
                  venues
                    .getByName(command.venueId)
                    .removeMember(Schema.encodeSync(RemoveMember)(command))
                    .pipe(Effect.orDie, Effect.flatMap(MemberOutcome.from)),
                leaveVenue: (command) =>
                  venues
                    .getByName(command.venueId)
                    .leaveVenue(Schema.encodeSync(LeaveVenue)(command))
                    .pipe(Effect.orDie, Effect.flatMap(MemberOutcome.from)),
                deleteVenue: (command) =>
                  venues
                    .getByName(command.venueId)
                    .deleteVenue(Schema.encodeSync(DeleteVenue)(command))
                    .pipe(
                      Effect.orDie,
                      Effect.flatMap(DeletedVenueOutcome.from)
                    ),
                handOverOwner: (command) =>
                  venues
                    .getByName(command.venueId)
                    .handOverOwner(Schema.encodeSync(HandOverOwner)(command))
                    .pipe(Effect.orDie, Effect.flatMap(MemberOutcome.from)),
              })
            ),
            Layer.provide(Auth.layer(authOptions)),
            Layer.provide([Mailer.resend(mailerOptions), inviteSeal]),
            Layer.provide(Guard.layer),
            Layer.provide(Turnstile.layer(turnstileKeys)),
            Layer.provide(
              Layer.succeed(RateLimiter)({
                allow: (key) =>
                  perAddress.limit({ key }).pipe(
                    // The binding reads the Worker's env, so the context is only a type.
                    Effect.provide(RuntimeContext.phantom),
                    Effect.map((outcome) => outcome.success),
                    // A broken limiter shouldn't stop sign-in. Turnstile and the
                    // per-email and daily limits still apply.
                    Effect.catchTag("RateLimitError", (failure) =>
                      Effect.logWarning(
                        "The rate limiter failed",
                        failure
                      ).pipe(Effect.as(true))
                    )
                  ),
              })
            ),
            Layer.provide([
              HttpPlatform.layer,
              Etag.layer,
              FetchHttpClient.layer,
              SecureRandom.layerWebCrypto,
              Digest.layerWebCrypto,
            ]),
            Layer.provide(sqlLayer)
          )
        )
      ),
    };
  }).pipe(
    Effect.provide([
      Cloudflare.Telemetry({
        enabled: true,
        headSamplingRate: 1,
        persist: true,
      }),
      Cloudflare.D1.QueryDatabaseBinding,
      Cloudflare.Queues.EventSourceLive,
      Cloudflare.Queues.WriteQueueBinding,
      Cloudflare.Workers.CronEventSourceLive,
      Cloudflare.Workers.RateLimitBinding,
    ])
  )
);
