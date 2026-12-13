import { sql } from "drizzle-orm";
import { check, foreignKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { authSchema } from "./owners.js";

/** Users, roles and sessions (AD-17). Seeded users only: no sign-up, password reset or OAuth. */

/** A user. The role CHECK is the one list of roles. Names are unique without regard to case. */
export const authUsers = authSchema.table(
  "users",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    role: text("role").notNull(),
    passwordHash: text("password_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check("users_role", sql`${t.role} IN ('employee', 'finance', 'operator')`),
    uniqueIndex("users_name_lower").on(sql`lower(${t.name})`),
  ],
);

/**
 * A session. Only the hash of its token is stored. Deleting a user ends its sessions. `absolute_expires_at` is a fixed
 * end set at creation (an invite's session, story 105); NULL for a sign-in, whose end comes from the windows alone.
 */
export const authSessions = authSchema.table(
  "sessions",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    absoluteExpiresAt: timestamp("absolute_expires_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    unique("sessions_token_hash_key").on(t.tokenHash),
    foreignKey({ name: "sessions_user_fk", columns: [t.userId], foreignColumns: [authUsers.id] }).onDelete("cascade"),
  ],
);
