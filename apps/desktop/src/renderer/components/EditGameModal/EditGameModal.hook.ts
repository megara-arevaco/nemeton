import { useDeferredValue, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { LibraryGame, LibrarySnapshot } from "@launcher/core";
import { useLudusaviQuery } from "../../queries/game.queries";
import type { LudusaviSuggestion } from "../../types/ludusavi";

export interface EditGameModalOptions {
  game: LibraryGame;
  onClose: () => void;
  onUpdated: (snapshot: LibrarySnapshot) => void;
}

export function useEditGameModal({ game, onClose, onUpdated }: EditGameModalOptions) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(game.title);
  const [executablePath, setExecutablePath] = useState(game.installPath);
  const [initialHours] = useState(
    () => Math.round((game.trackedPlaytimeSeconds / 3600) * 100) / 100,
  );
  const [hours, setHours] = useState(String(initialHours));
  const [steamAppId, setSteamAppId] = useState(game.steamAppId ?? "");
  const [ludusaviName, setLudusaviName] = useState(game.ludusaviGameName ?? "");
  const [error, setError] = useState("");
  const deferredLudusaviName = useDeferredValue(ludusaviName);
  const ludusaviQuery = useLudusaviQuery(
    deferredLudusaviName,
    ludusaviName !== game.ludusaviGameName,
  );
  const updateGameMutation = useMutation({
    mutationFn: (input: Parameters<Window["launcher"]["updateLocalGame"]>[1]) =>
      window.launcher.updateLocalGame(game.id, input),
  });
  const chooseExecutable = async () => {
    try {
      const result = await window.launcher.selectExecutable();

      if (result) {
        setExecutablePath(result.path);
      }
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : t("modal.error.chooseExecutable"),
      );
    }
  };

  const chooseLudusavi = (item: LudusaviSuggestion) => {
    setLudusaviName(item.name);

    if (item.steamAppId) {
      setSteamAppId(item.steamAppId);
    }
  };

  const save = async () => {
    const numericHours = Number(hours.replace(",", "."));

    if (!title.trim()) {
      setError(t("modal.error.gameNameRequired"));
      return;
    }
    if (!Number.isFinite(numericHours) || numericHours < 0) {
      setError(t("modal.error.invalidHours"));
      return;
    }

    try {
      const snapshot = await updateGameMutation.mutateAsync({
        title,
        executablePath,
        playtimeMinutes: numericHours === initialHours ? undefined : numericHours * 60,
        steamAppId: steamAppId.trim() || null,
        ludusaviGameName: ludusaviName.trim() || null,
      });
      onUpdated(snapshot);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("modal.error.updateGame"));
    }
  };

  return {
    title,
    setTitle,
    executablePath,
    setExecutablePath,
    hours,
    setHours,
    steamAppId,
    setSteamAppId,
    ludusaviName,
    setLudusaviName,
    ludusaviMatches: ludusaviQuery.data ?? [],
    saving: updateGameMutation.isPending,
    error,
    chooseExecutable,
    chooseLudusavi,
    save,
  };
}
