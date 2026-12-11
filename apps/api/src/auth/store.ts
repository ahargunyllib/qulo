import type { Email, UserId } from "@qulo/domain";
import { AuthSession, Timestamp, User } from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import type { SqlError } from "effect/sql";

/** The state of a Magic link row, so a failed redeem can say why. */
export type MagicLinkState = "unknown" | "used" | "expired";

export interface StoreShape {
  readonly insertMagicLink: (input: {
    readonly tokenHash: string;
    readonly email: Email;
    readonly now: DateTime.Utc;
    readonly expiresAt: DateTime.Utc;
  }) => Effect.Effect<void>;
  /** How many Magic links were made since `since`, for one email or for everyone. */
  readonly countMagicLinks: (input: {
    readonly email: Option.Option<Email>;
    readonly since: DateTime.Utc;
  }) => Effect.Effect<number>;
  /** Marks the link used if it is unused and unexpired, and returns its email. */
  readonly useMagicLink: (input: {
    readonly tokenHash: string;
    readonly now: DateTime.Utc;
  }) => Effect.Effect<Option.Option<Email>>;
  readonly magicLinkState: (input: {
    readonly tokenHash: string;
    readonly now: DateTime.Utc;
  }) => Effect.Effect<MagicLinkState>;
  /** The User with this email, created if there is none. */
  readonly userForEmail: (input: {
    readonly id: UserId;
    readonly email: Email;
    readonly now: DateTime.Utc;
  }) => Effect.Effect<User>;
  /**
   * The User with this Google account. Else the User with this email, now
   * linked to the account. Else a new User.
   */
  readonly userForGoogle: (input: {
    readonly id: UserId;
    readonly subject: string;
    readonly email: Email;
    readonly name: Option.Option<string>;
    readonly now: DateTime.Utc;
  }) => Effect.Effect<User>;
  readonly insertAuthSession: (input: {
    readonly authSession: AuthSession;
    readonly tokenHash: string;
  }) => Effect.Effect<void>;
  readonly findAuthSession: (input: {
    readonly tokenHash: string;
  }) => Effect.Effect<Option.Option<{ user: User; authSession: AuthSession }>>;
  readonly extendAuthSession: (input: {
    readonly authSession: AuthSession;
  }) => Effect.Effect<void>;
  readonly deleteAuthSession: (input: {
    readonly authSession: AuthSession;
  }) => Effect.Effect<void>;
}

export class Store extends Context.Service<Store, StoreShape>()(
  "api/auth/Store"
) {}

/** A failed query is a bug or an outage, not something a caller handles. */
const orDie = <A, R>(
  effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError, R>
) => Effect.orDie(effect);

const iso = (instant: DateTime.Utc) => DateTime.formatIso(instant);

const SessionRow = Schema.Struct({
  sessionId: AuthSession.fields.id,
  userId: User.fields.id,
  expiresAt: Timestamp,
  sessionCreatedAt: Timestamp,
  email: User.fields.email,
  name: User.fields.name,
  userCreatedAt: Timestamp,
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findUserByEmail = SqlSchema.findOneOption({
    Request: User.fields.email,
    Result: User,
    execute: (email) =>
      sql`SELECT id, email, name, created_at FROM users WHERE email = ${email}`,
  });

  const findUserBySubject = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: User,
    execute: (subject) =>
      sql`SELECT id, email, name, created_at FROM users WHERE google_subject = ${subject}`,
  });

  const savedUser = (email: Email) =>
    findUserByEmail(email).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.die("The User vanished right after it was saved"),
          onSome: Effect.succeed,
        })
      )
    );

  const findSession = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SessionRow,
    execute: (tokenHash) => sql`
      SELECT s.id AS session_id, s.user_id, s.expires_at, s.created_at AS session_created_at,
             u.email, u.name, u.created_at AS user_created_at
      FROM auth_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ${tokenHash} AND u.deleted_at IS NULL`,
  });

  return Store.of({
    insertMagicLink: (input) =>
      orDie(
        sql`INSERT INTO magic_links (token_hash, email, expires_at, created_at)
            VALUES (${input.tokenHash}, ${input.email}, ${iso(input.expiresAt)}, ${iso(input.now)})`.pipe(
          Effect.asVoid
        )
      ),
    countMagicLinks: (input) =>
      orDie(
        SqlSchema.findOneOption({
          Request: Schema.Void,
          Result: Schema.Struct({ count: Schema.Number }),
          execute: () =>
            Option.match(input.email, {
              onNone: () =>
                sql`SELECT count(*) AS count FROM magic_links
                    WHERE created_at >= ${iso(input.since)}`,
              onSome: (email) =>
                sql`SELECT count(*) AS count FROM magic_links
                    WHERE email = ${email} AND created_at >= ${iso(input.since)}`,
            }),
        })(undefined).pipe(
          Effect.map(
            Option.match({ onNone: () => 0, onSome: (row) => row.count })
          )
        )
      ),
    useMagicLink: (input) =>
      orDie(
        SqlSchema.findOneOption({
          Request: Schema.Struct({ tokenHash: Schema.String, now: Timestamp }),
          Result: Schema.Struct({ email: User.fields.email }),
          // One statement, so two tabs can't both use the same link.
          execute: (req) => sql`
            UPDATE magic_links SET used_at = ${req.now}
            WHERE token_hash = ${req.tokenHash} AND used_at IS NULL AND expires_at > ${req.now}
            RETURNING email`,
        })(input).pipe(Effect.map(Option.map((row) => row.email)))
      ),
    magicLinkState: (input) =>
      orDie(
        SqlSchema.findOneOption({
          Request: Schema.String,
          Result: Schema.Struct({
            usedAt: Schema.NullOr(Schema.String),
            expiresAt: Timestamp,
          }),
          execute: (tokenHash) =>
            sql`SELECT used_at, expires_at FROM magic_links WHERE token_hash = ${tokenHash}`,
        })(input.tokenHash).pipe(
          Effect.map(
            Option.match({
              onNone: (): MagicLinkState => "unknown",
              onSome: (row): MagicLinkState =>
                row.usedAt === null ? "expired" : "used",
            })
          )
        )
      ),
    userForEmail: (input) =>
      orDie(
        sql`INSERT INTO users (id, email, created_at)
            VALUES (${input.id}, ${input.email}, ${iso(input.now)})
            ON CONFLICT (email) DO NOTHING`.pipe(
          Effect.andThen(savedUser(input.email))
        )
      ),
    userForGoogle: (input) =>
      orDie(
        Effect.gen(function* () {
          const linked = yield* findUserBySubject(input.subject);

          if (Option.isSome(linked)) {
            return linked.value;
          }

          // Google checked the email, so the account joins the User who has it.
          yield* sql`INSERT INTO users (id, email, name, google_subject, created_at)
                     VALUES (${input.id}, ${input.email}, ${Option.getOrNull(input.name)},
                             ${input.subject}, ${iso(input.now)})
                     ON CONFLICT (email) DO UPDATE SET
                       google_subject = COALESCE(users.google_subject, excluded.google_subject),
                       name = COALESCE(users.name, excluded.name)`;

          return yield* savedUser(input.email);
        })
      ),
    insertAuthSession: (input) =>
      orDie(
        sql`INSERT INTO auth_sessions (id, token_hash, user_id, expires_at, created_at)
            VALUES (${input.authSession.id}, ${input.tokenHash}, ${input.authSession.userId},
                    ${iso(input.authSession.expiresAt)}, ${iso(input.authSession.createdAt)})`.pipe(
          Effect.asVoid
        )
      ),
    findAuthSession: (input) =>
      orDie(
        findSession(input.tokenHash).pipe(
          Effect.map(
            Option.map((row) => ({
              user: new User({
                id: row.userId,
                email: row.email,
                name: row.name,
                createdAt: row.userCreatedAt,
              }),
              authSession: new AuthSession({
                id: row.sessionId,
                userId: row.userId,
                expiresAt: row.expiresAt,
                createdAt: row.sessionCreatedAt,
              }),
            }))
          )
        )
      ),
    extendAuthSession: (input) =>
      orDie(
        sql`UPDATE auth_sessions SET expires_at = ${iso(input.authSession.expiresAt)}
            WHERE id = ${input.authSession.id}`.pipe(Effect.asVoid)
      ),
    deleteAuthSession: (input) =>
      orDie(
        sql`DELETE FROM auth_sessions WHERE id = ${input.authSession.id}`.pipe(
          Effect.asVoid
        )
      ),
  });
});

export const layer = Layer.effect(Store, make);
