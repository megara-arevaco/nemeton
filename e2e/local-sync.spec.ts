import { test, expect } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LibraryStore } from "../packages/core/src/library/store";
import { FolderSyncService } from "../apps/desktop/src/main/folder-sync";
import { SettingsStore } from "../apps/desktop/src/main/settings";
import { AchievementService } from "../apps/desktop/src/main/achievements";
import { SavegameManager } from "../apps/desktop/src/main/savegames";
import { PlaytimeSync } from "../apps/desktop/src/main/playtime-sync";

for (const firstSourceId of ["aaa", "zzz"]) {
  test(`local games installed independently share hours, sessions and save versions (${firstSourceId})`, async () => {
    const directory = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "nemeton-local-sync-"),
    );

    const databases: PlaytimeSync[] = [];

    try {
      const sync = path.join(directory, "sync");
      await fs.mkdir(sync);
      const devices = await Promise.all(
        ["a", "b"].map(async (name, index) => {
          const root = path.join(directory, name);
          const playtime = new PlaytimeSync(path.join(root, "playtime.sqlite"));
          databases.push(playtime);
          const store = new LibraryStore(
            path.join(root, "library.json"),
            playtime.deviceId,
          );
          const saves = new SavegameManager(path.join(root, "savegames.json"));
          const service = new FolderSyncService(
            store,
            new SettingsStore(path.join(root, "settings.json")),
            new AchievementService(path.join(root, "achievements.json")),
            playtime,
          );
          const snapshot = await store.addLocal({
            title: "Enshrouded",
            executablePath: path.join(root, "enshrouded.exe"),
          });
          const game = snapshot.games[0]!;
          game.sourceId = index === 0 ? firstSourceId : "mmm";
          game.playtimeMinutes = index === 0 ? 125 : 0;
          game.trackedPlaytimeSeconds = game.playtimeMinutes * 60;
          snapshot.sessions =
            index === 0
              ? [
                  {
                    id: "session-a",
                    gameId: game.id,
                    startedAt: "2026-01-01T12:00:00.000Z",
                    endedAt: "2026-01-01T12:05:00.000Z",
                    durationSeconds: 300,
                    origin: "launcher",
                  },
                ]
              : [];
          await fs.writeFile(path.join(root, "library.json"), JSON.stringify(snapshot));
          const savePath = path.join(root, "saves");
          await fs.mkdir(savePath);
          await fs.writeFile(path.join(savePath, "progress.sav"), name);
          await saves.addPath(game.id, savePath);
          await saves.backup(game.id, game.sourceId, sync);
          return { store, saves, service, game, playtime };
        }),
      );
      const [a, b] = devices as [(typeof devices)[number], (typeof devices)[number]];
      await a.service.sync(sync);
      await b.service.sync(sync);
      await a.service.sync(sync);
      await b.service.sync(sync);
      for (const device of devices) {
        const snapshot = await device.store.read();
        expect(snapshot.games).toHaveLength(1);
        const game = snapshot.games[0]!;
        expect(game.id).toBe(device.game.id);
        expect(game.installPath).toBe(device.game.installPath);
        expect(game.sourceId).toBe([firstSourceId, "mmm"].sort()[0]);
        expect(game.playtimeMinutes).toBe(125);
        expect(snapshot.sessions).toHaveLength(1);
        expect(snapshot.sessions[0]?.gameId).toBe(game.id);
        const versions = await device.saves.listVersions(sync, game.sourceId);
        expect(versions).toHaveLength(2);
        for (const version of versions) {
          expect(
            await device.saves.verifyVersion(sync, game.sourceId, version.id),
          ).toBe("verified");
        }
      }
      await b.store.addPlaytime(b.game.id, 600);
      await a.store.addPlaytime(a.game.id, 1200);
      await b.service.sync(sync);
      await a.service.sync(sync);
      await b.service.sync(sync);
      await a.service.sync(sync);
      const minutes = async (device: typeof a) =>
        device.playtime.withRemotePlaytime(await device.store.read()).games[0]
          ?.playtimeMinutes;
      expect(await minutes(a)).toBe(155);
      expect(await minutes(b)).toBe(155);

      const fileA = path.join(sync, "nemeton-playtime", `${a.playtime.deviceId}.json`);
      const oldFile = await fs.readFile(fileA, "utf8");
      await a.store.addPlaytime(a.game.id, 180);
      await a.service.sync(sync);
      await b.service.sync(sync);
      expect(await minutes(b)).toBe(158);
      await fs.writeFile(fileA, oldFile);
      await b.service.sync(sync);
      expect(await minutes(b)).toBe(158);
      await fs.rm(fileA);
      await b.service.sync(sync);
      expect(await minutes(b)).toBe(158);
      const reopened = new PlaytimeSync(path.join(directory, "b", "playtime.sqlite"));
      databases.push(reopened);
      expect(
        reopened.withRemotePlaytime(await b.store.read()).games[0]?.playtimeMinutes,
      ).toBe(158);

      await a.service.sync(sync);
      // Installing an imported entry attaches the executable to the same identity.
      const c = new LibraryStore(path.join(directory, "c", "library.json"));
      const cPlaytime = new PlaytimeSync(path.join(directory, "c", "playtime.sqlite"));
      databases.push(cPlaytime);
      await new FolderSyncService(
        c,
        new SettingsStore(path.join(directory, "c", "settings.json")),
        new AchievementService(path.join(directory, "c", "achievements.json")),
        cPlaytime,
      ).sync(sync);
      const imported = (await c.read()).games[0]!;
      const attached = await c.addLocal({
        title: "enshrouded",
        executablePath: path.join(directory, "c", "game.exe"),
      });
      expect(attached.games).toHaveLength(1);
      expect(attached.games[0]?.sourceId).toBe(imported.sourceId);
      expect(cPlaytime.withRemotePlaytime(attached).games[0]?.playtimeMinutes).toBe(
        158,
      );
      expect(attached.games[0]?.installed).toBe(true);
    } finally {
      databases.forEach((db) => db.close());
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
}
