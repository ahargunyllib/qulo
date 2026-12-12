import {
  Api,
  Board,
  boardClosed,
  boardLivePath,
  boardPing,
  boardPong,
  BoardPushJson,
  NotAllowed,
  VenueNotFound,
} from "@qulo/api";
import { VenueId } from "@qulo/domain";
import {
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Schema,
  Stream,
} from "effect";
import { Query, UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { billTag } from "./bills.ts";

/**
 * The Board as this tablet has it: the last Board it got, and whether its
 * live connection is open. While `live` is false the Board may be behind,
 * and the page says it is reconnecting.
 */
export const LiveBoardState = Schema.Struct({
  board: Board,
  live: Schema.Boolean,
});

export type LiveBoardState = typeof LiveBoardState.Type;

/** How often the tablet checks that an open socket is alive. */
const pingEvery = Duration.seconds(60);

/** A socket that doesn't answer a ping this soon is treated as dropped. */
const pongWithin = Duration.seconds(10);

/** While disconnected, the tablet reads the Board over HTTP this often. */
const slowRefresh = Duration.seconds(60);

/** How long to wait before reconnect attempt `attempt`, from 0: 1 s doubling to 30 s, with jitter. */
const backoff = (attempt: number) =>
  Duration.millis(
    Math.min(30_000, 1000 * 2 ** attempt) * (0.75 + Math.random() / 2)
  );

const decodePush = Schema.decodeUnknownOption(BoardPushJson);

/** Why a socket ended: its close code, and whether it carried a Board. */
interface Ended {
  readonly code: number;
  readonly gotBoard: boolean;
}

/**
 * Opens one Board socket and follows it until it ends. Each Board it
 * carries goes to `onBoard`. It checks the socket with a `ping` every minute
 * and when the window gets focus; the VenueObject answers `pong` without
 * waking. A socket that doesn't answer is closed and counts as dropped.
 */
const followSocket = (url: string, onBoard: (board: Board) => void) =>
  Effect.callback<Ended>((resume) => {
    const socket = new WebSocket(url);
    let gotBoard = false;
    let done = false;
    let waitingForPong: ReturnType<typeof setTimeout> | undefined;

    const end = (code: number) => {
      if (done) {
        return;
      }

      done = true;
      cleanUp();
      resume(Effect.succeed({ code, gotBoard }));
    };

    const check = () => {
      if (
        socket.readyState !== WebSocket.OPEN ||
        waitingForPong !== undefined
      ) {
        return;
      }

      socket.send(boardPing);
      waitingForPong = setTimeout(() => {
        socket.close();
        end(1006);
      }, Duration.toMillis(pongWithin));
    };

    const pinging = setInterval(check, Duration.toMillis(pingEvery));

    const cleanUp = () => {
      clearInterval(pinging);
      clearTimeout(waitingForPong);
      globalThis.removeEventListener("focus", check);
    };

    globalThis.addEventListener("focus", check);

    socket.addEventListener("message", (event) => {
      if (event.data === boardPong) {
        clearTimeout(waitingForPong);
        waitingForPong = undefined;

        return;
      }

      // Anything else is not a Board, so it changes nothing.
      for (const push of Option.toArray(decodePush(event.data))) {
        gotBoard = true;
        onBoard(push.board);
      }
    });

    socket.addEventListener("close", (event) => {
      end(event.code);
    });

    // Leaving the Board closes its socket.
    return Effect.sync(() => {
      done = true;
      cleanUp();
      socket.close(1000);
    });
  });

/**
 * The live Board, for any Member (#22). It follows the Venue's Board
 * WebSocket: the VenueObject sends the whole Board when the socket opens and
 * again after every Command that changes it, so every tablet shows the same
 * Board within a second. Running time and the estimate tick on the tablet,
 * from the Board's `now` and the pricing it carries.
 *
 * When the socket drops, the tablet keeps the last Board, marked not live,
 * and reconnects with backoff (1 s doubling to 30 s). A reconnect gets the
 * whole Board again. While disconnected it reads the Board over HTTP every
 * 60 seconds, and at once when it has none yet or the socket closed because
 * the User may no longer see the Board. That read fails with `VenueNotFound`
 * or `NotAllowed` when the User isn't a Member any more, which ends the
 * stream. The tablet never sends anything but a ping.
 */
export class LiveBoard extends Query.StreamService<LiveBoard>()(
  "web/api/LiveBoard",
  {
    args: { venueId: VenueId },
    success: LiveBoardState,
    error: Schema.Union([VenueNotFound, NotAllowed]),
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* ApiClient;

      return ({ venueId }: { readonly venueId: VenueId }) =>
        Stream.callback<LiveBoardState, VenueNotFound | NotAllowed>(
          Effect.fnUntraced(function* (queue) {
            const origin = new URL(globalThis.location.origin);
            origin.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
            const url = new URL(boardLivePath(venueId), origin).href;

            const state = {
              last: Option.none<Board>(),
              live: false,
              disconnectedAt: Date.now(),
              readAt: 0,
            };

            const show = (board: Board, live: boolean) => {
              state.last = Option.some(board);
              Queue.offerUnsafe(queue, { board, live });
            };

            /**
             * Reads the Board over HTTP. A refusal ends the stream; any other
             * failure, such as being offline, waits for the next try.
             * Answers whether it was refused.
             */
            const readOverHttp = Effect.gen(function* () {
              state.readAt = Date.now();

              const read = yield* client.board
                .board({ params: { venueId } })
                .pipe(Effect.exit);

              if (Exit.isSuccess(read)) {
                // A socket may have opened meanwhile, with a newer Board.
                if (!state.live) {
                  show(read.value, false);
                }

                return false;
              }

              const refusal = Exit.findErrorOption(read).pipe(
                Option.filter(
                  (error): error is VenueNotFound | NotAllowed =>
                    error._tag === "VenueNotFound" ||
                    error._tag === "NotAllowed"
                )
              );

              if (Option.isNone(refusal)) {
                return false;
              }

              yield* Queue.fail(queue, refusal.value);

              return true;
            });

            // The slow refresh, only while disconnected and after the drop
            // had a moment to recover.
            yield* Effect.forkScoped(
              Effect.forever(
                Effect.gen(function* () {
                  yield* Effect.sleep(Duration.seconds(5));

                  const now = Date.now();

                  if (
                    !state.live &&
                    now - state.disconnectedAt >= 10_000 &&
                    now - state.readAt >= Duration.toMillis(slowRefresh)
                  ) {
                    yield* readOverHttp;
                  }
                })
              )
            );

            let attempt = 0;

            for (;;) {
              const ended = yield* followSocket(url, (board) => {
                state.live = true;
                show(board, true);
              });

              state.live = false;
              state.disconnectedAt = Date.now();
              attempt = ended.gotBoard ? 0 : attempt + 1;

              if (Option.isSome(state.last)) {
                Queue.offerUnsafe(queue, {
                  board: state.last.value,
                  live: false,
                });
              }

              const refused =
                ended.code === boardClosed.notAllowed ||
                ended.code === boardClosed.venueGone;

              if (
                (refused || Option.isNone(state.last)) &&
                (yield* readOverHttp)
              ) {
                return;
              }

              yield* Effect.sleep(backoff(attempt));
            }
          })
        );
    })
  ).pipe(Layer.provide(ApiClient.layer));
}

/** Starts an Open session on a Free Table. Every tablet gets it by push. */
export class StartSession extends UiHttpApi.CommandService<StartSession>()(
  "web/api/StartSession",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "startSession",
  }
) {}

/**
 * Stops a running Session and prices its table time. Every tablet gets it
 * by push; its Bill is no longer an estimate.
 */
export class StopSession extends UiHttpApi.CommandService<StopSession>()(
  "web/api/StopSession",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "stopSession",
    invalidates: () => [billTag],
  }
) {}

/** Moves a running Session to a Free Table. Every tablet gets it by push. */
export class MoveSession extends UiHttpApi.CommandService<MoveSession>()(
  "web/api/MoveSession",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "moveSession",
  }
) {}

/**
 * A Session's recorded and effective times, and every Override of them, for
 * any Member. Fails with `VenueNotFound`, `NotAllowed` or `SessionNotFound`.
 */
export class GetSessionTimes extends UiHttpApi.QueryService<GetSessionTimes>()(
  "web/api/GetSessionTimes",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "sessionTimes",
    staleTime: "10 seconds",
  }
) {}

/**
 * Fixes a Session's start, a move or its stop, with a reason. The live Board
 * pushes the effective times to every tablet; the times shown here reload.
 */
export class OverrideSessionTimes extends UiHttpApi.CommandService<OverrideSessionTimes>()(
  "web/api/OverrideSessionTimes",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "overrideSessionTimes",
    invalidates: () => [GetSessionTimes, billTag],
  }
) {}
