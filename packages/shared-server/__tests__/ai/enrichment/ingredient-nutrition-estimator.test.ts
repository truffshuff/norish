import { beforeEach, describe, expect, it, vi } from "vitest";

const generateStructured = vi.hoisted(() => vi.fn());

vi.mock("@norish/shared-server/ai/runtime/runtime", () => ({ generateStructured }));
vi.mock("@norish/shared-server/logger", () => ({ aiLogger: { info: vi.fn(), warn: vi.fn() } }));

const { estimateFoodFacts, validateEstimatedFacts } =
  await import("@norish/shared-server/ai/enrichment/ingredient-nutrition-estimator");

const wanted = { numbers: true, density: true, pieceWeight: true };
const food = { name: "Example food", kindOf: [] };

function macros(kcal: number, fat: number, carbs: number, protein: number) {
  return { kcal, fat, carbs, protein };
}

beforeEach(() => {
  generateStructured.mockReset();
});

describe("nutrition estimates per 100 g", () => {
  it.each([
    macros(884, 100, 0, 0),
    macros(364, 1.1, 76.3, 10.3),
    macros(61, 3.3, 4.8, 3.3),
    macros(900, 100, 0, 0),
    macros(150, 0, 25, 0),
    macros(400, 0, 75, 0),
  ])("accepts %j", (per100g) => {
    expect(validateEstimatedFacts({ per100g }, wanted)).toMatchObject({
      accepted: { numbers: per100g },
      rejected: [],
    });
  });

  it.each([
    macros(-1, 0, 0, 0),
    macros(901, 100, 0, 0),
    macros(NaN, 0, 0, 0),
    macros(Infinity, 0, 0, 0),
    macros(100, -1, 10, 10),
    macros(100, NaN, 10, 10),
    macros(500, 0, 101, 0),
    macros(380, 2.5, 75, 28),
    macros(340, 0.5, 88, 32),
  ])("rejects values outside physical bounds: %j", (per100g) => {
    expect(validateEstimatedFacts({ per100g }, wanted)).toMatchObject({
      accepted: {},
      rejected: ["nutrition: invalid physical bounds"],
    });
  });

  it.each([
    macros(350, 3.3, 4.8, 3.3),
    macros(30, 0.5, 60, 15),
    macros(151, 0, 25, 0),
    macros(401, 0, 75, 0),
  ])("rejects calories that disagree with the macros: %j", (per100g) => {
    expect(validateEstimatedFacts({ per100g }, wanted)).toMatchObject({
      accepted: {},
      rejected: ["nutrition: substantial calorie discrepancy"],
    });
  });

  it("accepts all-zero nutrition and positive density with a warning", () => {
    const per100g = macros(0, 0, 0, 0);

    expect(validateEstimatedFacts({ per100g, gramsPerMl: 1 }, wanted)).toEqual({
      accepted: { numbers: per100g, density: 1 },
      rejected: [],
      warnings: ["nutrition: all-zero values require context"],
    });
  });
});

describe("conversion estimates", () => {
  it.each([0, -1, 0.003, 0.049, 2.001, NaN, Infinity])("rejects density %s", (gramsPerMl) => {
    expect(validateEstimatedFacts({ gramsPerMl }, wanted).accepted).toEqual({});
  });

  it.each([0.05, 0.53, 1.03, 2])("accepts density %s", (gramsPerMl) => {
    expect(validateEstimatedFacts({ gramsPerMl }, wanted).accepted).toEqual({
      density: gramsPerMl,
    });
  });

  it.each([0, -1, NaN, Infinity])("rejects piece weight %s", (gramsPerPiece) => {
    expect(validateEstimatedFacts({ gramsPerPiece }, wanted).accepted).toEqual({});
  });

  it("distinguishes an uncounted ingredient from an unknown piece weight", () => {
    expect(validateEstimatedFacts({ gramsPerPiece: "pieceless" }, wanted).accepted).toEqual({
      pieceWeight: null,
    });
    expect(validateEstimatedFacts({ gramsPerPiece: null }, wanted).accepted).toEqual({});
  });

  it("warns about unusual positive weights and keeps them", () => {
    expect(validateEstimatedFacts({ gramsPerPiece: 30_000 }, wanted)).toEqual({
      accepted: { pieceWeight: 30_000 },
      rejected: [],
      warnings: ["pieceWeight: unusual individual weight"],
    });
  });
});

describe("estimating ingredient facts", () => {
  it("keeps usable conversions when the same model answer contains invalid nutrition", async () => {
    generateStructured.mockResolvedValue({
      per100g: macros(350, 3.3, 4.8, 3.3),
      gramsPerMl: 1.03,
      gramsPerPiece: "pieceless",
    });

    await expect(estimateFoodFacts(food, wanted)).resolves.toEqual({
      density: 1.03,
      pieceWeight: null,
    });
  });

  it("does not invent facts when the model says every answer is unknown", async () => {
    generateStructured.mockResolvedValue({ per100g: null, gramsPerMl: null, gramsPerPiece: null });

    await expect(estimateFoodFacts(food, wanted)).resolves.toEqual({});
  });

  it("ignores unrequested facts and returns a valid requested piece weight", async () => {
    generateStructured.mockResolvedValue({
      per100g: macros(61, 3.3, 4.8, 3.3),
      gramsPerMl: 1.03,
      gramsPerPiece: 50,
    });

    await expect(
      estimateFoodFacts(food, { numbers: false, density: false, pieceWeight: true })
    ).resolves.toEqual({ pieceWeight: 50 });
  });
});
