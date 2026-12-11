import { Schema, SchemaTransformation } from "effect";

/** An instant, stored and sent as an ISO 8601 string in UTC. */
export const Timestamp = Schema.DateTimeUtcFromString;

export type Timestamp = typeof Timestamp.Type;

/** A lowercase email address. Qulo compares emails only in this form. */
export const Email = Schema.String.check(
  Schema.isMaxLength(254),
  Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/u)
).pipe(Schema.brand("Email"));

export type Email = typeof Email.Type;

/** An email as a person types it: trimmed and lowercased on decode. */
export const EmailInput = Schema.String.pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
  Schema.decodeTo(Email, SchemaTransformation.toLowerCase())
);

export const UserId = Schema.String.pipe(Schema.brand("UserId"));

export type UserId = typeof UserId.Type;

/** A person who signs in to Qulo with Google or a Magic link. */
export class User extends Schema.Class<User>("User")({
  id: UserId,
  email: Email,
  /** From Google. A User who only signs in with a Magic link has none. */
  name: Schema.OptionFromNullOr(Schema.String),
  createdAt: Timestamp,
}) {}

export const AuthSessionId = Schema.String.pipe(Schema.brand("AuthSessionId"));

export type AuthSessionId = typeof AuthSessionId.Type;

/** One signed-in browser of a User. */
export class AuthSession extends Schema.Class<AuthSession>("AuthSession")({
  id: AuthSessionId,
  userId: UserId,
  expiresAt: Timestamp,
  createdAt: Timestamp,
}) {}
