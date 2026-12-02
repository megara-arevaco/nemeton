import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  readTextIfExists,
  writeJsonAtomically,
  type LibrarySnapshot,
} from "@launcher/core";
import { z } from "zod";

const deviceIdSchema = z.uuid();
const gameIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,240}$/);

const deviceCountersSchema = z.object({
  version: z.literal(1),
  deviceId: deviceIdSchema,
  games: z
    .array(
      z.object({
        gameId: gameIdSchema,
        sourceId: gameIdSchema,
        seconds: z.int().nonnegative(),
      }),
    )
    .max(100_000),
});

type Counter = z.infer<typeof deviceCountersSchema>["games"][number];

export class PlaytimeSync {
  private readonly db: DatabaseSync;
  readonly deviceId: string;

  constructor(filePath: string) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const sqlite = process.getBuiltinModule("node:sqlite");

    this.db = new sqlite.DatabaseSync(filePath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_session (id TEXT PRIMARY KEY, game_id TEXT NOT NULL, seconds INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_counter (
        device_id TEXT NOT NULL,
        game_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        seconds INTEGER NOT NULL,
        PRIMARY KEY (device_id, game_id)
      );
      CREATE TABLE IF NOT EXISTS game_alias (source_id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL);
    `);
    this.db.prepare("INSERT OR IGNORE INTO device VALUES (1, ?)").run(randomUUID());
    this.deviceId = deviceIdSchema.parse(
      this.db.prepare("SELECT id FROM device").get()?.id,
    );
  }

  close() {
    this.db.close();
  }

  capture(snapshot: LibrarySnapshot) {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO local_session VALUES (?, ?, ?)",
    );
    this.transaction(() => {
      for (const session of snapshot.sessions) {
        if (session.playtimeDeviceId === this.deviceId) {
          insert.run(session.id, session.gameId, session.durationSeconds);
        }
      }
    });
  }

  async sync(syncFolder: string, snapshot: LibrarySnapshot) {
    this.capture(snapshot);
    const directory = path.join(syncFolder, "nemeton-playtime");
    const ownFile = `${this.deviceId}.json`;
    const currentGames = new Map(
      snapshot.games
        .filter((game) => game.source === "local")
        .map((game) => [game.id, game.sourceId]),
    );
    const totals = this.db
      .prepare(
        "SELECT game_id AS gameId, SUM(seconds) AS seconds FROM local_session GROUP BY game_id ORDER BY game_id",
      )
      .all() as Array<Pick<Counter, "gameId" | "seconds">>;
    const games = totals.flatMap((total) => {
      const sourceId = currentGames.get(total.gameId);
      return sourceId ? [{ ...total, sourceId }] : [];
    });
    await writeJsonAtomically(path.join(directory, ownFile), {
      version: 1,
      deviceId: this.deviceId,
      games,
    });

    const imports: Array<z.infer<typeof deviceCountersSchema>> = [];
    let importError: Error | undefined;

    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === ownFile) {
        continue;
      }

      const expectedId = entry.name.slice(0, -5);

      if (!deviceIdSchema.safeParse(expectedId).success) {
        continue;
      }
      try {
        const raw = await readTextIfExists(path.join(directory, entry.name));

        if (raw === null) {
          continue;
        }

        const payload = deviceCountersSchema.parse(JSON.parse(raw));

        if (payload.deviceId !== expectedId) {
          throw new Error("El identificador del equipo no coincide");
        }
        imports.push(payload);
      } catch (error) {
        importError ??= new Error(
          `No se pudo leer el historial de horas de ${expectedId}`,
          { cause: error },
        );
      }
    }

    const upsert = this.db.prepare(`
      INSERT INTO remote_counter VALUES (?, ?, ?, ?)
      ON CONFLICT(device_id, game_id) DO UPDATE SET
        source_id = MIN(source_id, excluded.source_id),
        seconds = MAX(seconds, excluded.seconds)
    `);
    this.transaction(() => {
      for (const payload of imports) {
        for (const counter of payload.games) {
          upsert.run(
            payload.deviceId,
            counter.gameId,
            counter.sourceId,
            counter.seconds,
          );
        }
      }
    });
    if (importError) {
      throw importError;
    }
  }

  linkGame(previousSourceId: string, sourceId: string) {
    this.db
      .prepare(
        `
      INSERT INTO game_alias VALUES (?, ?)
      ON CONFLICT(source_id) DO UPDATE SET canonical_id = MIN(canonical_id, excluded.canonical_id)
    `,
      )
      .run(previousSourceId, sourceId);
  }

  remoteSecondsByGame(snapshot: LibrarySnapshot) {
    const aliases = new Map(
      this.db
        .prepare(
          "SELECT source_id AS sourceId, canonical_id AS canonicalId FROM game_alias",
        )
        .all()
        .map((row) => [String(row.sourceId), String(row.canonicalId)]),
    );
    const resolveSource = (id: string) => {
      let sourceId = id;
      let alias = aliases.get(sourceId);

      while (alias && alias < sourceId) {
        sourceId = alias;
        alias = aliases.get(sourceId);
      }
      return sourceId;
    };
    const idsBySource = new Map(
      snapshot.games
        .filter((game) => game.source === "local")
        .map((game) => [resolveSource(game.sourceId), game.id]),
    );
    const byGame = new Map<string, Map<string, number>>();

    for (const row of this.db
      .prepare(
        "SELECT device_id AS deviceId, source_id AS sourceId, seconds FROM remote_counter",
      )
      .all()) {
      const gameId = idsBySource.get(resolveSource(String(row.sourceId)));

      if (!gameId) {
        continue;
      }

      const counters = byGame.get(gameId) ?? new Map<string, number>();
      const deviceId = String(row.deviceId);
      counters.set(deviceId, (counters.get(deviceId) ?? 0) + Number(row.seconds));
      byGame.set(gameId, counters);
    }
    // Portable imports can already include some sessions from the remote device.
    for (const session of snapshot.sessions) {
      if (!session.playtimeDeviceId) {
        continue;
      }

      const counters = byGame.get(session.gameId);
      const seconds = counters?.get(session.playtimeDeviceId);

      if (counters && seconds !== undefined) {
        counters.set(
          session.playtimeDeviceId,
          Math.max(0, seconds - session.durationSeconds),
        );
      }
    }
    return new Map(
      [...byGame].map(([gameId, counters]) => [
        gameId,
        [...counters.values()].reduce((sum, seconds) => sum + seconds, 0),
      ]),
    );
  }

  withRemotePlaytime(snapshot: LibrarySnapshot): LibrarySnapshot {
    const secondsByGame = this.remoteSecondsByGame(snapshot);
    return {
      ...snapshot,
      games: snapshot.games.map((game) => {
        const extra = secondsByGame.get(game.id);

        if (!extra) {
          return game;
        }

        const total = game.playtimeMinutes * 60 + game.playtimeSecondsRemainder + extra;
        return {
          ...game,
          playtimeMinutes: Math.floor(total / 60),
          playtimeSecondsRemainder: total % 60,
          trackedPlaytimeSeconds: game.trackedPlaytimeSeconds + extra,
        };
      }),
    };
  }

  private transaction(operation: () => void) {
    this.db.exec("BEGIN");
    try {
      operation();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
