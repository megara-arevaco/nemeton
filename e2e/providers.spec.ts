import fs from "node:fs/promises";
import path from "node:path";
import type { LibrarySnapshot } from "../packages/core/src/shared/types";
import { test, expect } from "./fixtures";

test.use({ gameCount: 1 });

test("legacy store copies stay on disk but are unavailable in the Steam and local library", async ({
  desktop: { directory, restart },
}) => {
  const library = path.join(directory, "data", "library.json");
  const snapshot = JSON.parse(await fs.readFile(library, "utf8")) as LibrarySnapshot;
  const local = snapshot.games[0];

  snapshot.games.push(
    ...(["epic", "gog"] as const).map((source) => ({
      ...local,
      source,
      id: `${source}-fixture`,
      title: `Legacy ${source}`,
      installed: true,
    })),
  );
  await fs.writeFile(library, JSON.stringify(snapshot));
  const page = await restart();

  await page
    .getByRole("group", { name: /^Juegos de la biblioteca/ })
    .getByRole("button", { name: new RegExp(local.title) })
    .click();
  await expect(page.locator(".game-hero")).toBeVisible();
  await expect(page.getByText(/^Legacy /)).toHaveCount(0);
  const bigPicture = page.getByRole("button", { name: "Entrar en Big Picture" });
  const entry = await bigPicture.boundingBox();
  const hero = await page.locator(".game-hero").boundingBox();
  expect(entry!.x + entry!.width).toBeCloseTo(hero!.x + hero!.width, 0);

  await bigPicture.click();
  await expect(page.getByRole("main", { name: "Big Picture" })).toHaveCSS(
    "overflow-y",
    "hidden",
  );
  await expect(
    page.evaluate(() =>
      window.launcher.launchGame("epic-fixture").then(
        () => "launched",
        (error: Error) => error.message,
      ),
    ),
  ).resolves.toContain("Unsupported game source");

  const saved = JSON.parse(await fs.readFile(library, "utf8")) as LibrarySnapshot;
  expect(saved.games.map(({ source }) => source)).toEqual(
    expect.arrayContaining(["local", "epic", "gog"]),
  );
});
