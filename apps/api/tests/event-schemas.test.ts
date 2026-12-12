import { readdirSync } from "node:fs";
import path from "node:path";

import { VenueEvent } from "@qulo/domain";
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

/**
 * One file per Event version: the JSON Schema of the JSON the Event is
 * stored and sent as. A merged version never changes (ADR 0003), so CI also
 * fails when a merged file here is changed, renamed or deleted.
 */
const snapshots = path.join(import.meta.dirname, "../event-schemas");

const versions = VenueEvent.members.map(
  (member) => [member.fields.type.ast.literal, member] as const
);

/** The snapshot file's text: the encoded schema, as stable JSON. */
const snapshotOf = (member: (typeof VenueEvent.members)[number]) =>
  `${JSON.stringify(Schema.toJsonSchemaDocument(member), null, 2)}\n`;

describe("Every Event version", () => {
  // A new version writes its snapshot on its first local run. In CI a
  // missing snapshot fails, so the snapshot merges with its version.
  it.each(versions)("%s keeps its merged schema", async (type, member) => {
    await expect(snapshotOf(member)).toMatchFileSnapshot(
      path.join(snapshots, `${type}.json`)
    );
  });

  it("is still in VenueEvent once snapshotted", () => {
    const types = new Set<unknown>(versions.map(([type]) => type));

    const removed = readdirSync(snapshots)
      .map((file) => path.basename(file, ".json"))
      .filter((type) => !types.has(type));

    expect(removed).toStrictEqual([]);
  });
});
