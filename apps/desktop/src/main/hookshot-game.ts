import type { LudusaviGame } from "./ludusavi.js";

export const hookshotGame: LudusaviGame = {
  name: "The Legend of Zelda: Ocarina of Time (Hookshot)",
  steamAppId: null,
  files: [
    { path: "<base>/user/save/*/account.sav", tags: ["save"] },
    { path: "<xdgData>/hookshot/save/*/account.sav", tags: ["save"] },
  ],
};

export const isOcarinaOfTimeAlias = (name: string | null | undefined) =>
  name === "The Legend of Zelda: Ocarina of Time" ||
  Boolean(name?.startsWith("The Legend of Zelda: Ocarina of Time (Ship of Harkinian"));
