/**
 * AI's estimate of a food's missing facts (Fill Gaps), its numbers per 100 g, density and piece
 * weight, in one request asking only for those wanted; not an AI Change, no Decision Model check.
 */
import { z } from "zod";

import type { Per100g } from "@norish/shared/contracts/ingredient-nutrition";
import { aiLogger } from "@norish/shared-server/logger";

import { generateStructured } from "../runtime/runtime";

/** A food as it is asked about: its name and what it is a kind of, nearest first. */
export interface FoodToEstimate {
  name: string;
  kindOf: readonly string[];
}

/** Which facts are asked for. */
export interface FactsWanted {
  numbers: boolean;
  pieceWeight: boolean;
  density: boolean;
}

/** What AI answered, for the facts asked; a null piece weight says it is not counted in pieces. */
export interface EstimatedFacts {
  numbers?: Per100g;
  pieceWeight?: number | null;
  density?: number;
}

const grams = (what: string) => z.number().describe(`${what} per 100 g, in grams.`);

const FACT_SCHEMAS = {
  per100g: z
    .object({
      kcal: z
        .number()
        .describe("Calories per 100 g, about fat * 9 + carbohydrates * 4 + protein * 4."),
      fat: grams("Fat"),
      carbs: grams("Carbohydrates"),
      protein: grams("Protein"),
    })
    .strict()
    .nullable(),
  gramsPerPiece: z
    .union([z.number(), z.literal("pieceless"), z.null()])
    .describe(
      "Positive grams per individual piece; pieceless if not normally counted; null if unknown."
    ),
  gramsPerMl: z
    .number()
    .nullable()
    .describe(
      "Positive grams per millilitre as measured in a kitchen; null if unknown or inappropriate."
    ),
} as const;

/** The answer, read back: every fact optional, since only the wanted ones were asked. */
const answerSchema = z.object({
  per100g: FACT_SCHEMAS.per100g.optional(),
  gramsPerPiece: FACT_SCHEMAS.gramsPerPiece.optional(),
  gramsPerMl: FACT_SCHEMAS.gramsPerMl.optional(),
});

function sections(food: FoodToEstimate, wanted: FactsWanted): string[] {
  const asked = [
    ...(wanted.numbers ? ["calories, fat, carbohydrates and protein per 100 g"] : []),
    ...(wanted.density ? ["grams per millilitre"] : []),
    ...(wanted.pieceWeight ? ["what one piece weighs"] : []),
  ];

  return [
    `Food: ${food.name}`,
    ...(food.kindOf.length > 0 ? [`A kind of: ${food.kindOf.join(", ")}`] : []),
    `Estimate only: ${asked.join("; ")}`,
    "For this request, the following response rules override any conflicting earlier instructions.",
    "If nutrition cannot be reliably estimated, return per100g=null.",
    "If density is unknown or inappropriate, return gramsPerMl=null.",
    'For piece weight return positive grams, the string "pieceless" if not normally counted, or null if unknown.',
    "For unidentified ingredients, preparation fragments or non-edible products, return null for every requested fact.",
    "Do not use zero as a substitute for unknown facts.",
    "Zero calorie foods may still have positive density.",
    "Never confuse the weight of a serving or package with the weight of one piece.",
  ];
}

/** Validate AI facts independently before accepting them for storage. */
export function validateEstimatedFacts(
  output: z.infer<typeof answerSchema>,
  wanted: FactsWanted
): {
  accepted: EstimatedFacts;
  rejected: string[];
  warnings: string[];
} {
  const accepted: EstimatedFacts = {};
  const rejected: string[] = [];
  const warnings: string[] = [];

  if (wanted.numbers && output.per100g != null) {
    const n = output.per100g;
    const macros = [n.fat, n.carbs, n.protein];
    const mass = macros.reduce((a, b) => a + b, 0);
    const energy = 9 * n.fat + 4 * n.carbs + 4 * n.protein;

    if (
      !Number.isFinite(n.kcal) ||
      n.kcal < 0 ||
      n.kcal > 900 ||
      macros.some((v) => !Number.isFinite(v) || v < 0 || v > 100) ||
      mass > 100.01
    ) {
      rejected.push("nutrition: invalid physical bounds");
    } else if (Math.abs(n.kcal - energy) > Math.max(50, 0.25 * Math.max(n.kcal, energy))) {
      rejected.push("nutrition: substantial calorie discrepancy");
    } else {
      accepted.numbers = n;

      if (n.kcal === 0 && mass === 0) {
        warnings.push("nutrition: all-zero values require context");
      }
    }
  }

  if (wanted.density && output.gramsPerMl != null) {
    const density = output.gramsPerMl;

    if (!Number.isFinite(density) || density <= 0) {
      rejected.push("density: invalid physical bounds");
    } else if (density < 0.05 || density > 2) {
      rejected.push("density: outside conservative AI culinary bounds");
    } else {
      accepted.density = density;
    }
  }

  if (wanted.pieceWeight) {
    const weight = output.gramsPerPiece;

    if (weight === "pieceless") {
      accepted.pieceWeight = null;
    } else if (typeof weight === "number") {
      if (Number.isFinite(weight) && weight > 0) {
        accepted.pieceWeight = weight;

        if (weight < 0.01 || weight > 25000) {
          warnings.push("pieceWeight: unusual individual weight");
        }
      } else {
        rejected.push("pieceWeight: invalid physical bounds");
      }
    }
  }

  return { accepted, rejected, warnings };
}

/** Ask AI for a food's wanted facts. Throws whatever the runtime throws. */
export async function estimateFoodFacts(
  food: FoodToEstimate,
  wanted: FactsWanted
): Promise<EstimatedFacts> {
  const schema = z
    .object({
      ...(wanted.numbers ? { per100g: FACT_SCHEMAS.per100g } : {}),
      ...(wanted.pieceWeight ? { gramsPerPiece: FACT_SCHEMAS.gramsPerPiece } : {}),
      ...(wanted.density ? { gramsPerMl: FACT_SCHEMAS.gramsPerMl } : {}),
    })
    .strict();
  const startedAt = Date.now();

  aiLogger.info(
    {
      feature: "ingredient-nutrition",
      food: food.name,
      parents: food.kindOf,
      requested: wanted,
    },
    "Nutrition estimate requested"
  );

  const output = await (async () => {
    try {
      return answerSchema.parse(
        await generateStructured({
          prompt: "ingredient-nutrition",
          schema,
          sections: sections(food, wanted),
        })
      );
    } catch (error) {
      aiLogger.warn(
        {
          feature: "ingredient-nutrition",
          food: food.name,
          parents: food.kindOf,
          requested: wanted,
          durationMs: Date.now() - startedAt,
          err: error,
        },
        "Nutrition estimate rejected"
      );
      throw error;
    }
  })();

  aiLogger.info(
    {
      feature: "ingredient-nutrition",
      food: food.name,
      parents: food.kindOf,
      requested: wanted,
      estimated: output,
      durationMs: Date.now() - startedAt,
    },
    "Nutrition estimate received"
  );

  const { accepted, rejected, warnings } = validateEstimatedFacts(output, wanted);

  aiLogger.info(
    {
      feature: "ingredient-nutrition",
      food: food.name,
      parents: food.kindOf,
      requested: wanted,
      accepted,
      rejected,
      warnings,
    },
    "Nutrition estimate validated"
  );

  return accepted;
}
