import { beforeEach, describe, expect, it, vi } from "vitest";

const catalogue = vi.hoisted(() => ({
  findCatalogueIngredient: vi.fn(),
  findCatalogueIngredientNames: vi.fn(),
  findIngredientIdsAmong: vi.fn(),
  listListedIngredientIds: vi.fn(),
}));
const nutrition = vi.hoisted(() => ({
  findNutritionLineage: vi.fn(),
  saveNutritionEstimate: vi.fn(),
}));
const findNutritionGaps = vi.hoisted(() => vi.fn());
const estimateFoodFacts = vi.hoisted(() => vi.fn());
const changed = vi.hoisted(() => vi.fn());

vi.mock("@norish/db/repositories/ingredient-catalogue", () => catalogue);
vi.mock("@norish/db/repositories/ingredient-nutrition", () => nutrition);
vi.mock("@norish/shared-server/ai/enrichment/ingredient-nutrition-estimator", () => ({
  estimateFoodFacts,
}));
vi.mock("@norish/shared-server/ingredients/nutrition/ingredient-nutrition", () => ({
  findNutritionGaps,
}));
vi.mock("@norish/shared-server/ingredients/changes", () => ({
  ingredientChanges: () => ({ changed }),
}));
vi.mock("@norish/shared-server/ingredients/icon-rounds", () => ({
  listFoodsShowingNoIcon: () => [],
}));

const { fillNutritionGaps, listFillGapsFoods, listFoodsWithGaps } =
  await import("@norish/shared-server/ingredients/nutrition/fill-gaps");

const food = { id: "food", name: "Plum", flagged: false, parentId: null };
const gaps = { numbers: true, pieceWeight: true, density: true };
const asked = { nutrition: true, conversions: true };
const numbers = { kcal: 44, fat: 0, carbs: 10, protein: 1 };

beforeEach(() => {
  vi.resetAllMocks();
  catalogue.findCatalogueIngredient.mockResolvedValue(food);
  catalogue.findCatalogueIngredientNames.mockResolvedValue(new Map([[food.id, food.name]]));
  catalogue.findIngredientIdsAmong.mockResolvedValue(new Set([food.id]));
  catalogue.listListedIngredientIds.mockResolvedValue([food.id, "flagged"]);
  findNutritionGaps.mockResolvedValue(new Map([[food.id, gaps]]));
  nutrition.findNutritionLineage.mockResolvedValue(new Map([[food.id, food]]));
  nutrition.saveNutritionEstimate.mockResolvedValue(true);
  estimateFoodFacts.mockResolvedValue({ numbers, density: 1.1 });
});

describe("enumerating ingredient nutrition gaps", () => {
  it("keeps listed, unflagged foods only and preserves input order without duplicates", async () => {
    catalogue.findIngredientIdsAmong.mockResolvedValue(new Set([food.id, "flagged", "other"]));
    catalogue.findCatalogueIngredientNames.mockResolvedValue(
      new Map([
        [food.id, food.name],
        ["other", "Pear"],
      ])
    );
    findNutritionGaps.mockResolvedValue(
      new Map([
        [food.id, gaps],
        ["other", gaps],
      ])
    );

    await expect(
      listFoodsWithGaps(["other", "flagged", food.id, "unlisted", "other"], asked)
    ).resolves.toEqual([
      { id: "other", name: "Pear" },
      { id: food.id, name: food.name },
    ]);
    expect(catalogue.findCatalogueIngredientNames).toHaveBeenCalledExactlyOnceWith(
      [food.id, "flagged", "other"],
      { unflaggedOnly: true }
    );
    expect(findNutritionGaps).toHaveBeenCalledExactlyOnceWith([food.id, "other"]);
  });

  it("applies the flagged filter to both catalogue gap lists", async () => {
    const { nutrition, conversions } = await listFillGapsFoods({ icons: {}, none: [] });

    expect(nutrition).toEqual([{ id: food.id, name: food.name }]);
    expect(conversions).toEqual(nutrition);
    expect(catalogue.findCatalogueIngredientNames).toHaveBeenCalledExactlyOnceWith(
      [food.id, "flagged"],
      { unflaggedOnly: true }
    );
  });
});

describe("filling ingredient nutrition gaps", () => {
  it.each(["flagged", "unlisted", "deleted"])(
    "skips a %s food before asking the model",
    async (state) => {
      if (state === "flagged")
        catalogue.findCatalogueIngredient.mockResolvedValue({ ...food, flagged: true });
      if (state === "unlisted") catalogue.findIngredientIdsAmong.mockResolvedValue(new Set());
      if (state === "deleted") catalogue.findCatalogueIngredient.mockResolvedValue(null);

      await expect(fillNutritionGaps(food.id, asked)).resolves.toEqual({
        outcome: "skipped",
        reason: state === "deleted" ? "not-found" : "ineligible",
      });
      expect(estimateFoodFacts).not.toHaveBeenCalled();
      expect(nutrition.saveNutritionEstimate).not.toHaveBeenCalled();
    }
  );

  it.each([{ flagged: true }, { name: "Pear" }, { parentId: "other" }])(
    "discards a response when the catalogue changes to %j",
    async (edit) => {
      catalogue.findCatalogueIngredient
        .mockResolvedValueOnce(food)
        .mockResolvedValueOnce({ ...food, ...edit });

      await expect(fillNutritionGaps(food.id, asked)).resolves.toEqual({
        outcome: "skipped",
        reason: "ineligible",
      });
      expect(estimateFoodFacts).toHaveBeenCalledOnce();
      expect(nutrition.saveNutritionEstimate).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    }
  );

  it("discards a response when the food becomes unlisted or is removed", async () => {
    catalogue.findIngredientIdsAmong
      .mockResolvedValueOnce(new Set([food.id]))
      .mockResolvedValueOnce(new Set());
    await expect(fillNutritionGaps(food.id, asked)).resolves.toEqual({
      outcome: "skipped",
      reason: "ineligible",
    });
    catalogue.findCatalogueIngredient.mockResolvedValueOnce(food).mockResolvedValueOnce(null);
    await expect(fillNutritionGaps(food.id, asked)).resolves.toEqual({
      outcome: "skipped",
      reason: "not-found",
    });
    expect(nutrition.saveNutritionEstimate).not.toHaveBeenCalled();
  });

  it("saves only facts that were requested, accepted and still missing", async () => {
    findNutritionGaps.mockResolvedValueOnce(new Map([[food.id, { ...gaps, pieceWeight: false }]]));
    findNutritionGaps.mockResolvedValueOnce(new Map([[food.id, { ...gaps, numbers: false }]]));
    estimateFoodFacts.mockResolvedValue({ numbers, pieceWeight: 30, density: 1.1 });

    await expect(fillNutritionGaps(food.id, asked)).resolves.toEqual({
      outcome: "filled",
      facts: ["density"],
    });
    expect(nutrition.saveNutritionEstimate).toHaveBeenCalledExactlyOnceWith(food.id, {
      density: 1.1,
    });
    expect(changed).toHaveBeenCalledExactlyOnceWith([food.id]);
  });

  it("keeps an explicit pieceless answer and reports that fact", async () => {
    estimateFoodFacts.mockResolvedValue({ pieceWeight: null });

    await expect(fillNutritionGaps(food.id, asked)).resolves.toEqual({
      outcome: "filled",
      facts: ["pieceWeight"],
    });
    expect(nutrition.saveNutritionEstimate).toHaveBeenCalledExactlyOnceWith(food.id, {
      pieceWeight: null,
      pieceless: true,
    });
  });

  it("does no write or broadcast when there are no usable facts", async () => {
    estimateFoodFacts.mockResolvedValue({});

    await expect(fillNutritionGaps(food.id, asked)).resolves.toEqual({
      outcome: "skipped",
      reason: "no-valid-facts",
    });
    expect(nutrition.saveNutritionEstimate).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });
});
