import { reconcilePlatformPlaytime } from "./groups.js";
import {
  readTextIfExists,
  withFileLock,
  writeJsonAtomically,
} from "../shared/persistence.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isValidSteamAppId } from "../shared/types.js";
import type {
  LibraryGame,
  LibrarySnapshot,
  LocalGameInput,
  LocalGameAssets,
  SteamCandidate,
  SteamOwnedGame,
} from "../shared/types.js";
import {
  isUnresolvedSteamArtwork,
  steamFallbackArtwork,
  type SteamArtwork,
} from "../artwork/steam.js";
const emptySnapshot = (): LibrarySnapshot => ({
  version: 1,
  games: [],
  sessions: [],
  excludedGameKeys: [],
});

const excludedSteamAppIds = new Set(["228980"]);

const isLegacySteamLibraryArtwork = (url: string | null | undefined): boolean =>
  Boolean(
    url?.includes("/library_600x900_2x.jpg") || url?.includes("/library_hero.jpg"),
  );

const retainedArtwork = (url: string | null | undefined) =>
  isLegacySteamLibraryArtwork(url) ? null : (url ?? null);

const steamArtwork = (appId: string) => steamFallbackArtwork(appId);

interface LibraryCacheEntry {
  stamp: string;
  revision: number;
  snapshot: LibrarySnapshot;
  byId: Map<string, LibraryGame>;
}

// Shared between stores; callers always receive their own mutable objects.
const libraryCache = new Map<string, LibraryCacheEntry>();
const snapshotRevisions = new WeakMap<LibrarySnapshot, number>();
let nextSnapshotRevision = 0;

export class LibraryStore {
  constructor(
    private readonly filePath: string,
    private readonly playtimeDeviceId?: string,
  ) {}

  async read(): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const { snapshot, revision } = await this.loadCached();
      const copy = {
        ...snapshot,
        games: snapshot.games.map((game) => ({
          ...game,
          tags: game.tags ? [...game.tags] : undefined,
          collections: game.collections ? [...game.collections] : undefined,
        })),
        sessions: snapshot.sessions.map((session) => ({ ...session })),
        excludedGameKeys: [...(snapshot.excludedGameKeys ?? [])],
      };
      snapshotRevisions.set(copy, revision);
      return copy;
    });
  }

  getSnapshotRevision(snapshot: LibrarySnapshot) {
    return snapshotRevisions.get(snapshot);
  }

  async getGame(gameId: string): Promise<LibraryGame | null> {
    return withFileLock(this.filePath, async () => {
      const game = (await this.loadCached()).byId.get(gameId);
      return game
        ? {
            ...game,
            tags: game.tags ? [...game.tags] : undefined,
            collections: game.collections ? [...game.collections] : undefined,
          }
        : null;
    });
  }

  private async loadCached(): Promise<LibraryCacheEntry> {
    const key = path.resolve(this.filePath);
    const info = await fs.promises.stat(key).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    });

    if (!info) {
      libraryCache.delete(key);
      return {
        stamp: "missing",
        revision: ++nextSnapshotRevision,
        snapshot: emptySnapshot(),
        byId: new Map(),
      };
    }

    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const cached = libraryCache.get(key);

    if (cached?.stamp === stamp) {
      return cached;
    }

    const raw = await readTextIfExists(key);

    if (!raw) {
      throw new Error("La biblioteca está vacía o ha desaparecido");
    }
    try {
      const parsed = JSON.parse(raw) as LibrarySnapshot;

      if (parsed.version !== 1 || !Array.isArray(parsed.games)) {
        throw new Error("Formato de biblioteca no válido");
      }

      const snapshot: LibrarySnapshot = {
        ...parsed,
        sessions: parsed.sessions ?? [],
        excludedGameKeys: parsed.excludedGameKeys ?? [],
        games: parsed.games
          .filter(
            (game) =>
              game.source !== "steam" || !excludedSteamAppIds.has(game.sourceId),
          )
          .map((game) => ({
            ...game,
            achievementStateId: game.achievementStateId ?? null,
            coverPath: game.coverPath ?? null,
            coverUrl:
              retainedArtwork(game.coverUrl) ??
              (game.source === "steam" ? steamArtwork(game.sourceId).coverUrl : null),
            heroUrl:
              retainedArtwork(game.heroUrl) ??
              (game.source === "steam" ? steamArtwork(game.sourceId).heroUrl : null),
            playtimeSecondsRemainder: game.playtimeSecondsRemainder ?? 0,
            platformPlaytimeMinutes:
              game.platformPlaytimeMinutes ??
              (game.source === "steam" ? game.playtimeMinutes : null),
            trackedPlaytimeSeconds:
              game.trackedPlaytimeSeconds ??
              (game.source === "local"
                ? game.playtimeMinutes * 60 + (game.playtimeSecondsRemainder ?? 0)
                : 0),
            installed: game.installed ?? Boolean(game.installPath),
            hiddenFromLibrary: game.hiddenFromLibrary ?? false,
            updatedAt: game.updatedAt ?? game.importedAt,
          })),
      };
      const entry = {
        stamp,
        revision: ++nextSnapshotRevision,
        snapshot,
        byId: new Map(snapshot.games.map((game) => [game.id, game])),
      };

      if (libraryCache.size >= 32) {
        libraryCache.delete(libraryCache.keys().next().value!);
      }
      libraryCache.set(key, entry);
      return entry;
    } catch {
      throw new Error("La biblioteca está dañada; se conserva el archivo original");
    }
  }

  async importSteam(candidates: SteamCandidate[]): Promise<LibrarySnapshot> {
    return this.importSteamSnapshot(null, candidates);
  }

  async importSteamAccount(ownedGames: SteamOwnedGame[]): Promise<LibrarySnapshot> {
    return this.importSteamSnapshot(ownedGames, null);
  }

  async importSteamSnapshot(
    ownedGames: SteamOwnedGame[] | null,
    installedGames: SteamCandidate[] | null,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      let snapshot = await this.read();

      if (ownedGames) {
        snapshot = this.applySteamAccount(snapshot, ownedGames);
      }
      if (installedGames) {
        snapshot = this.applySteamInstalled(snapshot, installedGames);
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  async resolveSteamArtwork(
    artwork: Map<string, SteamArtwork>,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      let changed = false;

      for (const game of snapshot.games) {
        const resolved = artwork.get(game.sourceId);

        if (game.source !== "steam" || game.coverPath || !resolved) {
          continue;
        }
        // Recheck under the lock: never overwrite a user's concurrent artwork edit.
        for (const field of ["coverUrl", "heroUrl"] as const) {
          if (
            isUnresolvedSteamArtwork(game[field]) &&
            !isUnresolvedSteamArtwork(resolved[field])
          ) {
            game[field] = resolved[field];
            changed = true;
          }
        }
      }
      if (changed) {
        await this.write(snapshot);
      }
      return snapshot;
    });
  }

  private applySteamInstalled(
    snapshot: LibrarySnapshot,
    candidates: SteamCandidate[],
  ): LibrarySnapshot {
    const excludedGameKeys = new Set(snapshot.excludedGameKeys ?? []);
    const games = new Map(
      snapshot.games.map((game) => [`${game.source}:${game.sourceId}`, game]),
    );

    const installedAppIds = new Set(candidates.map((candidate) => candidate.appId));

    for (const game of games.values()) {
      if (
        game.source === "steam" &&
        !installedAppIds.has(game.sourceId) &&
        (game.installed || game.installPath)
      ) {
        game.installed = false;
        game.installationState = undefined;
        game.installPath = "";
        game.updatedAt = new Date().toISOString();
      }
    }

    for (const candidate of candidates) {
      if (
        excludedSteamAppIds.has(candidate.appId) ||
        excludedGameKeys.has(`steam:${candidate.appId}`)
      ) {
        continue;
      }

      const key = `steam:${candidate.appId}`;
      const previous = games.get(key);
      const reconciled = reconcilePlatformPlaytime(previous, candidate.playtimeMinutes);

      if (previous && reconciled.externalSeconds > 0) {
        const endedAt = candidate.lastPlayedAt ?? new Date().toISOString();
        snapshot.sessions.push({
          id: randomUUID(),
          gameId: previous.id,
          startedAt: new Date(
            new Date(endedAt).getTime() - reconciled.externalSeconds * 1000,
          ).toISOString(),
          endedAt,
          durationSeconds: reconciled.externalSeconds,
          origin: "provider-sync",
        });
      }

      const game: LibraryGame = {
        ...previous,
        id: previous?.id ?? randomUUID(),
        source: "steam",
        sourceId: candidate.appId,
        title: candidate.title,
        installPath: candidate.installPath,
        launchUri: `steam://rungameid/${candidate.appId}`,
        coverPath: previous?.coverPath ?? null,
        coverUrl:
          retainedArtwork(previous?.coverUrl) ?? steamArtwork(candidate.appId).coverUrl,
        heroUrl:
          retainedArtwork(previous?.heroUrl) ?? steamArtwork(candidate.appId).heroUrl,
        playtimeMinutes: reconciled.playtimeMinutes,
        playtimeSecondsRemainder: reconciled.playtimeSecondsRemainder,
        platformPlaytimeMinutes: reconciled.platformPlaytimeMinutes,
        platformCreditedSeconds: reconciled.platformCreditedSeconds,
        playtimeOverlapUnknown: reconciled.playtimeOverlapUnknown,
        trackedPlaytimeSeconds: previous?.trackedPlaytimeSeconds ?? 0,
        installed: candidate.installationState !== "installing",
        installationState: candidate.installationState ?? "installed",
        hiddenFromLibrary: previous?.hiddenFromLibrary ?? false,
        favorite: previous?.favorite ?? false,
        backlogStatus: previous?.backlogStatus ?? null,
        lastPlayedAt: candidate.lastPlayedAt ?? previous?.lastPlayedAt ?? null,
        importedAt: previous?.importedAt ?? new Date().toISOString(),
        updatedAt:
          previous?.updatedAt ?? previous?.importedAt ?? new Date().toISOString(),
      };
      games.set(key, game);
    }

    const next: LibrarySnapshot = {
      version: 1,
      games: [...games.values()].sort((a, b) => a.title.localeCompare(b.title)),
      sessions: snapshot.sessions,
      excludedGameKeys: snapshot.excludedGameKeys ?? [],
    };
    return next;
  }

  private applySteamAccount(
    snapshot: LibrarySnapshot,
    ownedGames: SteamOwnedGame[],
  ): LibrarySnapshot {
    const excludedGameKeys = new Set(snapshot.excludedGameKeys ?? []);
    const games = new Map(
      snapshot.games.map((game) => [`${game.source}:${game.sourceId}`, game]),
    );

    for (const owned of ownedGames) {
      if (
        excludedSteamAppIds.has(owned.appId) ||
        excludedGameKeys.has(`steam:${owned.appId}`)
      ) {
        continue;
      }

      const key = `steam:${owned.appId}`;
      const previous = games.get(key);
      const reconciled = reconcilePlatformPlaytime(previous, owned.playtimeMinutes);

      if (previous && reconciled.externalSeconds > 0) {
        const endedAt = owned.lastPlayedAt ?? new Date().toISOString();
        snapshot.sessions.push({
          id: randomUUID(),
          gameId: previous.id,
          startedAt: new Date(
            new Date(endedAt).getTime() - reconciled.externalSeconds * 1000,
          ).toISOString(),
          endedAt,
          durationSeconds: reconciled.externalSeconds,
          origin: "provider-sync",
        });
      }

      games.set(key, {
        ...previous,
        id: previous?.id ?? randomUUID(),
        source: "steam",
        sourceId: owned.appId,
        title: owned.title,
        installPath: previous?.installPath ?? "",
        launchUri: `steam://rungameid/${owned.appId}`,
        coverPath: previous?.coverPath ?? null,
        coverUrl:
          retainedArtwork(previous?.coverUrl) ?? steamArtwork(owned.appId).coverUrl,
        heroUrl:
          retainedArtwork(previous?.heroUrl) ?? steamArtwork(owned.appId).heroUrl,
        playtimeMinutes: reconciled.playtimeMinutes,
        playtimeSecondsRemainder: reconciled.playtimeSecondsRemainder,
        platformPlaytimeMinutes: reconciled.platformPlaytimeMinutes,
        platformCreditedSeconds: reconciled.platformCreditedSeconds,
        playtimeOverlapUnknown: reconciled.playtimeOverlapUnknown,
        trackedPlaytimeSeconds: previous?.trackedPlaytimeSeconds ?? 0,
        lastPlayedAt: owned.lastPlayedAt ?? previous?.lastPlayedAt ?? null,
        importedAt: previous?.importedAt ?? new Date().toISOString(),
        updatedAt:
          previous?.updatedAt ?? previous?.importedAt ?? new Date().toISOString(),
        installed: previous?.installed ?? false,
        hiddenFromLibrary: previous?.hiddenFromLibrary ?? false,
        favorite: previous?.favorite ?? false,
        backlogStatus: previous?.backlogStatus ?? null,
      });
    }

    const next = {
      ...snapshot,
      games: [...games.values()].sort((a, b) => a.title.localeCompare(b.title)),
    };
    return next;
  }

  async importProviderGames(
    provider: "epic" | "gog",
    products: Array<{
      id: string;
      title: string;
      installPath: string;
      coverUrl: string | null;
      playtimeMinutes?: number;
    }>,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const excluded = new Set(snapshot.excludedGameKeys ?? []);

      for (const product of products) {
        if (excluded.has(`${provider}:${product.id}`)) {
          continue;
        }

        const previous = snapshot.games.find(
          (game) => game.source === provider && game.sourceId === product.id,
        );
        const now = new Date().toISOString();
        const reconciled =
          product.playtimeMinutes === undefined
            ? null
            : reconcilePlatformPlaytime(previous, product.playtimeMinutes);
        const game: LibraryGame = {
          id: previous?.id ?? randomUUID(),
          source: provider,
          sourceId: product.id,
          title: product.title,
          installPath: product.installPath,
          installed: Boolean(product.installPath),
          launchUri: null,
          coverPath: null,
          coverUrl: product.coverUrl,
          heroUrl: product.coverUrl,
          playtimeMinutes: 0,
          playtimeSecondsRemainder: 0,
          platformPlaytimeMinutes: null,
          trackedPlaytimeSeconds: 0,
          lastPlayedAt: null,
          importedAt: now,
          ...previous,
          ...(reconciled
            ? {
                playtimeMinutes: reconciled.playtimeMinutes,
                playtimeSecondsRemainder: reconciled.playtimeSecondsRemainder,
                platformPlaytimeMinutes: reconciled.platformPlaytimeMinutes,
                platformCreditedSeconds: reconciled.platformCreditedSeconds,
                playtimeOverlapUnknown: reconciled.playtimeOverlapUnknown,
              }
            : {}),
        };

        if (previous && reconciled && reconciled.externalSeconds > 0) {
          const endedAt = new Date().toISOString();
          snapshot.sessions.push({
            id: randomUUID(),
            gameId: game.id,
            startedAt: new Date(
              Date.now() - reconciled.externalSeconds * 1000,
            ).toISOString(),
            endedAt,
            durationSeconds: reconciled.externalSeconds,
            origin: "provider-sync",
          });
        }
        game.installPath = product.installPath;
        game.installed = Boolean(product.installPath);
        game.coverUrl ??= product.coverUrl;
        if (previous) {
          snapshot.games[snapshot.games.findIndex((item) => item.id === previous.id)] =
            game;
        } else {
          snapshot.games.push(game);
        }
      }
      snapshot.games.sort((a, b) => a.title.localeCompare(b.title));
      await this.write(snapshot);
      return snapshot;
    });
  }
  async setProviderInstall(
    gameId: string,
    installPath: string,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (!game || !["epic", "gog"].includes(game.source)) {
        throw new Error("invalid-provider");
      }
      game.installPath = installPath;
      game.installed = Boolean(installPath);
      game.updatedAt = new Date().toISOString();
      await this.write(snapshot);
      return snapshot;
    });
  }

  async addLocal(input: LocalGameInput): Promise<LibrarySnapshot> {
    return this.addLocalBatch([input]);
  }

  async addLocalBatch(inputs: LocalGameInput[]): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();

      for (const input of inputs) {
        const normalizedPath = input.executablePath
          ? path.resolve(input.executablePath)
          : "";
        let previous = normalizedPath
          ? snapshot.games.find(
              (game) =>
                game.source === "local" &&
                game.installPath &&
                path.resolve(game.installPath) === normalizedPath,
            )
          : undefined;

        // A synchronized game has no executable on this machine. Reuse its
        // identity so its history and save backups follow the new installation.
        if (!previous && normalizedPath) {
          const matches = snapshot.games.filter(
            (game) =>
              game.source === "local" &&
              !game.installPath &&
              game.title.trim().toLowerCase() === input.title.trim().toLowerCase() &&
              !(
                game.steamAppId &&
                input.steamAppId &&
                game.steamAppId !== input.steamAppId
              ),
          );

          if (matches.length === 1) {
            previous = matches[0]!;
            previous.installPath = normalizedPath;
            previous.installed = true;
            previous.updatedAt = new Date().toISOString();
            previous.steamAppId ??= input.steamAppId ?? null;
            previous.ludusaviGameName ??= input.ludusaviGameName ?? null;
          }
        }

        if (!previous) {
          const now = new Date().toISOString();
          snapshot.games.push({
            id: randomUUID(),
            source: "local",
            sourceId: randomUUID(),
            steamAppId: input.steamAppId ?? null,
            achievementStateId: null,
            ludusaviGameName: input.ludusaviGameName ?? null,
            title: input.title.trim(),
            installPath: normalizedPath,
            launchUri: null,
            coverPath: input.coverPath ?? null,
            coverUrl: input.coverUrl ?? null,
            heroUrl: input.heroUrl ?? null,
            playtimeMinutes: 0,
            playtimeSecondsRemainder: 0,
            platformPlaytimeMinutes: null,
            trackedPlaytimeSeconds: 0,
            installed: Boolean(normalizedPath),
            hiddenFromLibrary: false,
            favorite: false,
            backlogStatus: null,
            lastPlayedAt: null,
            importedAt: now,
            updatedAt: now,
          });
        }
      }
      snapshot.games.sort((a, b) => a.title.localeCompare(b.title));
      await this.write(snapshot);
      return snapshot;
    });
  }

  async updateLocalGame(
    gameId: string,
    input: {
      title: string;
      executablePath: string;
      playtimeMinutes?: number;
      steamAppId?: string | null;
      ludusaviGameName?: string | null;
    },
    remotePlaytimeSeconds = 0,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find(
        (item) => item.id === gameId && item.source === "local",
      );

      if (!game) {
        throw new Error("No se encontró el juego local");
      }
      game.title = input.title.trim();
      game.installPath = input.executablePath ? path.resolve(input.executablePath) : "";
      game.installed = Boolean(game.installPath);
      if (input.playtimeMinutes !== undefined) {
        const recordedSeconds = snapshot.sessions
          .filter((session) => session.gameId === gameId && session.playtimeDeviceId)
          .reduce((total, session) => total + session.durationSeconds, 0);
        const seconds = Math.max(
          recordedSeconds,
          Math.round(input.playtimeMinutes * 60) - remotePlaytimeSeconds,
        );
        game.playtimeMinutes = Math.floor(seconds / 60);
        game.playtimeSecondsRemainder = seconds % 60;
        game.trackedPlaytimeSeconds = seconds;
      }
      game.steamAppId = input.steamAppId?.trim() || null;
      game.ludusaviGameName = input.ludusaviGameName?.trim() || null;
      game.updatedAt = new Date().toISOString();
      snapshot.games.sort((a, b) => a.title.localeCompare(b.title));
      await this.write(snapshot);
      return snapshot;
    });
  }

  async linkLocalGamesToLudusavi(
    updates: Array<{
      gameId: string;
      installPath: string;
      previousName?: string | null;
      name: string;
      steamAppId: string | null;
    }>,
  ) {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const byId = new Map(snapshot.games.map((game) => [game.id, game]));
      let count = 0;

      for (const update of updates) {
        const game = byId.get(update.gameId);

        if (
          game?.source !== "local" ||
          game.installPath !== update.installPath ||
          game.ludusaviGameName !== update.previousName
        ) {
          continue;
        }

        game.ludusaviGameName = update.name;
        game.steamAppId ??= update.steamAppId;
        game.updatedAt = new Date().toISOString();
        count += 1;
      }
      if (count) {
        await this.write(snapshot);
      }

      return { snapshot, count };
    });
  }

  async setCover(gameId: string, coverPath: string | null): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (game) {
        game.coverPath = coverPath;
        game.updatedAt = new Date().toISOString();
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  async setAchievementStateId(
    gameId: string,
    achievementStateId: string,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      if (!/^\d+$/.test(achievementStateId)) {
        return this.read();
      }

      const snapshot = await this.read();
      const game = snapshot.games.find(
        (item) => item.id === gameId && item.source === "local",
      );

      if (game && game.achievementStateId !== achievementStateId) {
        game.achievementStateId = achievementStateId;
        game.updatedAt = new Date().toISOString();
        await this.write(snapshot);
      }
      return snapshot;
    });
  }

  async linkCopies(
    gameIds: string[],
    canonicalId: string | null,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const selected = new Set(gameIds);

      if (
        !selected.size ||
        [...selected].some((id) => !snapshot.games.some((game) => game.id === id))
      ) {
        throw new Error("Selecciona copias existentes");
      }

      const groups = new Set(
        snapshot.games
          .filter((game) => selected.has(game.id))
          .map((game) => game.canonicalId)
          .filter(Boolean),
      );

      for (const game of snapshot.games) {
        if (
          selected.has(game.id) ||
          (canonicalId && game.canonicalId && groups.has(game.canonicalId))
        ) {
          game.canonicalId = canonicalId;
          game.updatedAt = new Date().toISOString();
        }
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  async organizeGame(
    gameId: string,
    state: { tags?: string[]; collections?: string[] },
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (!game) {
        throw new Error("No se encontró el juego");
      }
      for (const field of ["tags", "collections"] as const) {
        if (state[field]) {
          game[field] = [
            ...new Set(state[field]!.map((item) => item.trim()).filter(Boolean)),
          ];
        }
      }
      game.updatedAt = new Date().toISOString();
      await this.write(snapshot);
      return snapshot;
    });
  }

  async setCollectionState(
    gameId: string,
    state: {
      favorite?: boolean;
      backlogStatus?: "pending" | "playing" | "finished" | null;
    },
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (!game) {
        throw new Error("No se encontró el juego");
      }
      for (const copy of snapshot.games.filter(
        (copy) =>
          copy.id === game.id ||
          (game.canonicalId && copy.canonicalId === game.canonicalId),
      )) {
        if (state.favorite !== undefined) {
          copy.favorite = state.favorite;
        }
        if (state.backlogStatus !== undefined) {
          copy.backlogStatus = state.backlogStatus;
        }
        copy.updatedAt = new Date().toISOString();
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  async hideFromLibrary(gameId: string): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (game) {
        game.hiddenFromLibrary = true;
        game.updatedAt = new Date().toISOString();
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  async deleteForever(gameId: string): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (!game) {
        throw new Error("No se encontró el juego");
      }

      const excludedGameKey = `${game.source}:${game.sourceId}`;
      snapshot.games = snapshot.games.filter((item) => item.id !== gameId);
      snapshot.sessions = snapshot.sessions.filter(
        (session) => session.gameId !== gameId,
      );
      snapshot.excludedGameKeys = [
        ...new Set([...(snapshot.excludedGameKeys ?? []), excludedGameKey]),
      ];
      await this.write(snapshot);
      return snapshot;
    });
  }

  async createSafetyBackup(label: string): Promise<string | null> {
    return withFileLock(this.filePath, async () => {
      const info = await fs.promises
        .lstat(this.filePath)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            return null;
          }
          throw error;
        });

      if (!info) {
        return null;
      }
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error("No se crea una copia de seguridad de una ruta no regular");
      }

      const safeLabel = label.replace(/[^a-z0-9-]/gi, "-");
      const backupPath = `${this.filePath}.${safeLabel}-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
      await fs.promises.copyFile(this.filePath, backupPath, fs.constants.COPYFILE_EXCL);
      return backupPath;
    });
  }

  async importPortableSnapshot(remote: LibrarySnapshot): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      for (const game of remote.games) {
        if (
          game.source === "steam" &&
          (!isValidSteamAppId(game.sourceId) ||
            (game.steamAppId != null && game.steamAppId !== game.sourceId))
        ) {
          throw new Error("El juego Steam importado no contiene un AppID coherente");
        }
      }

      const current = await this.read();
      const currentGameIds = new Set(current.games.map((game) => game.id));

      if (current.sessions.some((session) => !currentGameIds.has(session.gameId))) {
        throw new Error(
          "La biblioteca local contiene sesiones sin juego; importación cancelada",
        );
      }

      const currentExcludedGameKeys = new Set(current.excludedGameKeys ?? []);
      const remoteExcludedGameKeys = new Set(remote.excludedGameKeys ?? []);
      // Exclusions travel with the merge, but are import filters—not deletion commands.
      const excludedGameKeys = new Set([
        ...currentExcludedGameKeys,
        ...remoteExcludedGameKeys,
      ]);
      const games = new Map(
        current.games.map((game) => [`${game.source}:${game.sourceId}`, { ...game }]),
      );
      const importedIds = new Map<string, string>();

      for (const imported of remote.games) {
        const key = `${imported.source}:${imported.sourceId}`;
        const existing = games.get(key);

        // Either device's exclusion blocks importing this record, but never removes a local one.
        if (currentExcludedGameKeys.has(key) || remoteExcludedGameKeys.has(key)) {
          continue;
        }

        const id = existing?.id ?? randomUUID();
        importedIds.set(imported.id, id);
        games.set(key, {
          ...imported,
          id,
          installPath: existing?.installPath ?? "",
          launchUri:
            existing?.launchUri ??
            (imported.source === "steam"
              ? `steam://rungameid/${imported.sourceId}`
              : null),
          coverPath: existing?.coverPath ?? imported.coverPath ?? null,
          installed: existing?.installed ?? false,
          hiddenFromLibrary:
            existing?.hiddenFromLibrary ?? imported.hiddenFromLibrary ?? false,
          playtimeMinutes: Math.max(
            existing?.playtimeMinutes ?? 0,
            imported.playtimeMinutes,
          ),
          trackedPlaytimeSeconds: Math.max(
            existing?.trackedPlaytimeSeconds ?? 0,
            imported.trackedPlaytimeSeconds,
          ),
          playtimeSecondsRemainder:
            existing?.playtimeSecondsRemainder ?? imported.playtimeSecondsRemainder,
          // Local preferences win on identity matches; importing another device must not
          // silently replace a user's collection state.
          canonicalId: existing?.canonicalId ?? imported.canonicalId ?? null,
          tags: existing?.tags ?? imported.tags,
          collections: existing?.collections ?? imported.collections,
          favorite: existing?.favorite ?? imported.favorite ?? false,
          backlogStatus: existing?.backlogStatus ?? imported.backlogStatus ?? null,
          lastPlayedAt:
            [existing?.lastPlayedAt, imported.lastPlayedAt]
              .filter((value): value is string => Boolean(value))
              .sort()
              .at(-1) ?? null,
          updatedAt: new Date().toISOString(),
        });
      }

      const retainedIds = new Set([...games.values()].map((game) => game.id));
      const sessions = new Map(
        current.sessions.map((session) => [session.id, { ...session }]),
      );
      const sessionKey = (session: LibrarySnapshot["sessions"][number]) =>
        [
          session.gameId,
          session.startedAt,
          session.endedAt,
          session.durationSeconds,
          session.origin ?? "launcher",
        ].join("\0");
      const knownSessions = new Set(current.sessions.map(sessionKey));

      for (const session of remote.sessions) {
        const gameId = importedIds.get(session.gameId);

        if (!gameId || !retainedIds.has(gameId)) {
          continue;
        }

        const merged = { ...session, gameId };
        const key = sessionKey(merged);

        if (knownSessions.has(key)) {
          continue;
        }

        const id = sessions.has(session.id) ? randomUUID() : session.id;
        sessions.set(id, { ...merged, id });
        knownSessions.add(key);
      }

      const next: LibrarySnapshot = {
        version: 1,
        games: [...games.values()].sort((a, b) => a.title.localeCompare(b.title)),
        sessions: [...sessions.values()].sort((a, b) =>
          a.startedAt.localeCompare(b.startedAt),
        ),
        excludedGameKeys: [...excludedGameKeys],
      };
      await this.write(next);
      return next;
    });
  }

  async repairOrphanSessions(
    decisions: Array<{ sessionId: string; gameId: string | null }>,
  ): Promise<{
    snapshot: LibrarySnapshot;
    repairedCount: number;
    discardedCount: number;
  }> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const gameIds = new Set(snapshot.games.map((game) => game.id));
      const orphans = new Map(
        snapshot.sessions
          .filter((session) => !gameIds.has(session.gameId))
          .map((session) => [session.id, session]),
      );
      const selected = new Set<string>();

      for (const decision of decisions) {
        if (selected.has(decision.sessionId) || !orphans.has(decision.sessionId)) {
          throw new Error(
            "La sesión huérfana cambió; vuelve a diagnosticar antes de reparar",
          );
        }
        if (decision.gameId !== null && !gameIds.has(decision.gameId)) {
          throw new Error("El juego elegido para reparar la sesión ya no existe");
        }
        selected.add(decision.sessionId);
      }
      if (!decisions.length) {
        throw new Error("Selecciona al menos una decisión explícita");
      }

      let repairedCount = 0;
      let discardedCount = 0;
      const repaired = new Map(
        decisions.map((decision) => [decision.sessionId, decision]),
      );
      snapshot.sessions = snapshot.sessions.flatMap((session) => {
        const decision = repaired.get(session.id);

        if (!decision) {
          return [session];
        }
        if (decision.gameId === null) {
          discardedCount += 1;
          return [];
        }
        repairedCount += 1;
        return [{ ...session, gameId: decision.gameId }];
      });
      await this.write(snapshot);
      return { snapshot, repairedCount, discardedCount };
    });
  }

  async mergeRemoteManual(
    remote: LibrarySnapshot,
    beforeRelink?: (previousSourceId: string, sourceId: string) => Promise<void>,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const excludedGameKeys = new Set([
        ...(snapshot.excludedGameKeys ?? []),
        ...(remote.excludedGameKeys ?? []),
      ]);
      const games = new Map(
        snapshot.games.map((game) => [`${game.source}:${game.sourceId}`, game]),
      );

      const remoteIds = new Map<string, string>();
      const sameGame = (a: LibraryGame, b: LibraryGame) =>
        a.source === "local" &&
        b.source === "local" &&
        a.title.trim().toLowerCase() === b.title.trim().toLowerCase() &&
        !(a.steamAppId && b.steamAppId && a.steamAppId !== b.steamAppId);

      for (const remoteGame of remote.games.filter((game) => game.source === "local")) {
        let key = `local:${remoteGame.sourceId}`;

        if (excludedGameKeys.has(key)) {
          games.delete(key);
          continue;
        }

        let localGame = games.get(key);
        let sourceId = remoteGame.sourceId;

        if (!localGame && beforeRelink) {
          const matches = [...games.values()].filter((game) =>
            sameGame(game, remoteGame),
          );
          const remoteMatches = remote.games.filter((game) =>
            sameGame(game, remoteGame),
          );

          if (
            matches.length === 1 &&
            remoteMatches.length === 1 &&
            !excludedGameKeys.has(`local:${matches[0]!.sourceId}`)
          ) {
            localGame = matches[0]!;
            sourceId = [localGame.sourceId, remoteGame.sourceId].sort()[0]!;
            const previousSourceId =
              sourceId === localGame.sourceId
                ? remoteGame.sourceId
                : localGame.sourceId;
            // Copy backups before publishing the unified identity. Keep the originals.
            await beforeRelink(previousSourceId, sourceId);
            games.delete(`local:${localGame.sourceId}`);
            key = `local:${sourceId}`;
          }
        }
        remoteIds.set(remoteGame.id, localGame?.id ?? remoteGame.id);
        const localUpdatedAt = localGame?.updatedAt ?? localGame?.importedAt ?? "";
        const remoteUpdatedAt = remoteGame.updatedAt ?? remoteGame.importedAt;
        const metadata =
          !localGame || remoteUpdatedAt > localUpdatedAt ? remoteGame : localGame;
        games.set(key, {
          ...metadata,
          id: localGame?.id ?? remoteGame.id,
          sourceId,
          installPath: localGame?.installPath ?? "",
          launchUri: null,
          coverPath: localGame?.coverPath ?? null,
          playtimeMinutes: Math.max(
            localGame?.playtimeMinutes ?? 0,
            remoteGame.playtimeMinutes,
          ),
          playtimeSecondsRemainder:
            (localGame?.playtimeMinutes ?? 0) > remoteGame.playtimeMinutes
              ? (localGame?.playtimeSecondsRemainder ?? 0)
              : (localGame?.playtimeMinutes ?? 0) === remoteGame.playtimeMinutes
                ? Math.max(
                    localGame?.playtimeSecondsRemainder ?? 0,
                    remoteGame.playtimeSecondsRemainder,
                  )
                : remoteGame.playtimeSecondsRemainder,
          trackedPlaytimeSeconds: Math.max(
            localGame?.trackedPlaytimeSeconds ?? 0,
            remoteGame.trackedPlaytimeSeconds,
          ),
          installed: Boolean(localGame?.installPath),
          updatedAt: [localUpdatedAt, remoteUpdatedAt].sort().at(-1),
          lastPlayedAt:
            [localGame?.lastPlayedAt, remoteGame.lastPlayedAt]
              .filter((value): value is string => Boolean(value))
              .sort()
              .at(-1) ?? null,
        });
      }

      for (const excludedGameKey of excludedGameKeys) {
        games.delete(excludedGameKey);
      }

      const retainedGameIds = new Set([...games.values()].map((game) => game.id));
      const sessions = new Map(
        snapshot.sessions
          .filter((session) => retainedGameIds.has(session.gameId))
          .map((session) => [session.id, session]),
      );
      remote.sessions.forEach((session) => {
        const gameId = remoteIds.get(session.gameId);

        if (gameId && retainedGameIds.has(gameId) && !sessions.has(session.id)) {
          sessions.set(session.id, { ...session, gameId });
        }
      });
      // Session IDs identify the same play on every device. Add independent
      // sessions once, retaining the largest historical baseline without sessions.
      const durationByGame = (entries: LibrarySnapshot["sessions"]) => {
        const totals = new Map<string, number>();

        for (const session of entries) {
          totals.set(
            session.gameId,
            (totals.get(session.gameId) ?? 0) + session.durationSeconds,
          );
        }
        return totals;
      };
      const localDurations = durationByGame(snapshot.sessions);
      const remoteDurations = durationByGame(remote.sessions);
      const mergedDurations = durationByGame([...sessions.values()]);
      const localById = new Map(snapshot.games.map((game) => [game.id, game]));
      const remoteByLocalId = new Map(
        remote.games.map((game) => [remoteIds.get(game.id), game]),
      );

      for (const game of games.values()) {
        if (game.source !== "local") {
          continue;
        }

        const local = localById.get(game.id);
        const incoming = remoteByLocalId.get(game.id);

        if (!incoming) {
          continue;
        }

        const localSeconds = localDurations.get(game.id) ?? 0;
        const remoteSeconds = remoteDurations.get(incoming.id) ?? 0;
        const mergedSeconds = mergedDurations.get(game.id) ?? 0;
        const total =
          Math.max(
            0,
            (local ? local.playtimeMinutes * 60 + local.playtimeSecondsRemainder : 0) -
              localSeconds,
            incoming.playtimeMinutes * 60 +
              incoming.playtimeSecondsRemainder -
              remoteSeconds,
          ) + mergedSeconds;
        game.playtimeMinutes = Math.floor(total / 60);
        game.playtimeSecondsRemainder = total % 60;
        game.trackedPlaytimeSeconds =
          Math.max(
            0,
            (local?.trackedPlaytimeSeconds ?? 0) - localSeconds,
            incoming.trackedPlaytimeSeconds - remoteSeconds,
          ) + mergedSeconds;
      }

      const next = {
        version: 1 as const,
        games: [...games.values()].sort((a, b) => a.title.localeCompare(b.title)),
        sessions: [...sessions.values()].sort((a, b) =>
          a.startedAt.localeCompare(b.startedAt),
        ),
        excludedGameKeys: [...excludedGameKeys],
      };
      await this.write(next);
      return next;
    });
  }

  async exportManualHistory(): Promise<LibrarySnapshot> {
    const snapshot = await this.read();
    const deviceSeconds = new Map<string, number>();

    for (const session of snapshot.sessions) {
      if (session.playtimeDeviceId) {
        deviceSeconds.set(
          session.gameId,
          (deviceSeconds.get(session.gameId) ?? 0) + session.durationSeconds,
        );
      }
    }

    const manualGames = snapshot.games
      .filter((game) => game.source === "local")
      .map((game) => {
        const seconds = deviceSeconds.get(game.id) ?? 0;
        const baseline = Math.max(
          0,
          game.playtimeMinutes * 60 + game.playtimeSecondsRemainder - seconds,
        );
        return {
          ...game,
          playtimeMinutes: Math.floor(baseline / 60),
          playtimeSecondsRemainder: baseline % 60,
          trackedPlaytimeSeconds: Math.max(0, game.trackedPlaytimeSeconds - seconds),
          installPath: "",
          launchUri: null,
          installed: false,
          coverPath: null,
        };
      });
    const ids = new Set(manualGames.map((game) => game.id));
    return {
      version: 1,
      games: manualGames,
      sessions: snapshot.sessions.filter(
        (session) => ids.has(session.gameId) && !session.playtimeDeviceId,
      ),
      excludedGameKeys: snapshot.excludedGameKeys ?? [],
    };
  }

  async fillLocalGameAssets(
    updates: Array<{ gameId: string; assets: LocalGameAssets }>,
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();

      for (const { gameId, assets } of updates) {
        const game = snapshot.games.find((item) => item.id === gameId);

        if (
          !game ||
          game.source !== "local" ||
          game.coverPath ||
          game.hiddenFromLibrary
        ) {
          continue;
        }
        game.coverUrl ||= assets.coverUrl ?? null;
        game.heroUrl ||= assets.heroUrl ?? null;
        game.steamAppId ??= assets.steamAppId ?? null;
        game.ludusaviGameName ??= assets.ludusaviGameName ?? null;
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  async setRemoteArtwork(
    gameId: string,
    artwork: { coverUrl: string; heroUrl: string; steamAppId?: string | null },
  ): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (game) {
        game.coverPath = null;
        game.coverUrl = artwork.coverUrl;
        game.heroUrl = artwork.heroUrl;
        if (game.source === "local" && artwork.steamAppId) {
          game.steamAppId = artwork.steamAppId;
        }
        game.updatedAt = new Date().toISOString();
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  async addPlaytime(gameId: string, elapsedSeconds: number): Promise<LibrarySnapshot> {
    return withFileLock(this.filePath, async () => {
      const snapshot = await this.read();
      const game = snapshot.games.find((item) => item.id === gameId);

      if (game) {
        const durationSeconds = Math.max(0, elapsedSeconds);
        const totalSeconds = (game.playtimeSecondsRemainder ?? 0) + durationSeconds;
        game.playtimeMinutes += Math.floor(totalSeconds / 60);
        game.playtimeSecondsRemainder = totalSeconds % 60;
        game.trackedPlaytimeSeconds =
          (game.trackedPlaytimeSeconds ?? 0) + durationSeconds;
        game.lastPlayedAt = new Date().toISOString();
        game.updatedAt = game.lastPlayedAt;
        snapshot.sessions.push({
          playtimeDeviceId: game.source === "local" ? this.playtimeDeviceId : undefined,
          id: randomUUID(),
          gameId,
          startedAt: new Date(Date.now() - durationSeconds * 1_000).toISOString(),
          endedAt: new Date().toISOString(),
          durationSeconds,
          origin: "launcher",
        });
      }
      await this.write(snapshot);
      return snapshot;
    });
  }

  private async write(snapshot: LibrarySnapshot): Promise<void> {
    if (await writeJsonAtomically(this.filePath, snapshot)) {
      libraryCache.delete(path.resolve(this.filePath));
    }
    snapshotRevisions.set(snapshot, ++nextSnapshotRevision);
  }
}
