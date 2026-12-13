import { describe, expect, it } from "vitest";
import { countNumber, groupDigits, LabelledNumber, moneyNumber, tokenNumber } from "../src/ui/labelledNumber.js";
import { costExport, PRICE_LIST } from "./fixtures.js";
import { render } from "./support/render.js";

const [costRow] = costExport.rows;
if (costRow === undefined) throw new Error("the cost fixture has a row");
// `cost` and the token counts are optional in a cost row (story 42): the fixture carries them.
const { cost: costOfRow, inputTokens } = costRow;
if (costOfRow === undefined || inputTokens === undefined) throw new Error("the cost fixture's row has cost and tokens");

describe("a labelled number (REQ-240, INV-9)", () => {
  it("shows 7290 estimated as `7.290` with its disc alone in a table cell", async () => {
    const root = await render((h) => LabelledNumber(h, countNumber({ value: 7290, label: "estimated" })));
    const num = root.querySelector(".num");
    expect(num?.firstChild?.textContent).toBe("7.290");
    const mark = root.querySelector(".num > .trust");
    expect(mark?.getAttribute("data-trust")).toBe("estimated");
    expect(mark?.getAttribute("role")).toBe("img");
    expect(mark?.getAttribute("aria-label")).toBe("estimated");
    expect(mark?.getAttribute("title")).toBe("estimated");
    expect(mark?.textContent).toBe("");
  });

  it("in a card, the word follows the disc and the mark is no image", async () => {
    const root = await render((h) =>
      LabelledNumber(h, { ...countNumber({ value: 266, label: "counted" }), word: true }),
    );
    const mark = root.querySelector(".num > .trust");
    expect(mark?.textContent).toBe("counted");
    expect(mark?.getAttribute("role")).toBeNull();
    expect(mark?.getAttribute("title")).toBe("counted by the kernel");
  });

  it("renders every label as sent, never choosing one", async () => {
    for (const label of ["counted", "reported", "converted", "estimated"] as const) {
      const root = await render((h) => LabelledNumber(h, countNumber({ value: 1, label })));
      expect(root.querySelector(".trust")?.getAttribute("data-trust")).toBe(label);
    }
  });

  it("writes money as the integer of micro-USD it was sent as, and names its price list", () => {
    expect(moneyNumber(costOfRow)).toEqual({
      text: "1.250.000 µUSD",
      label: "converted",
      title: `converted, price list ${PRICE_LIST}`,
    });
  });

  it("names the source of a token count", () => {
    expect(tokenNumber(inputTokens)).toEqual({
      text: "120.000",
      label: "estimated",
      title: "estimated, scripted",
    });
  });

  it("groups digits by three with a dot and refuses anything but a non-negative integer", () => {
    expect([0, 7, 999, 1000, 7290, 1234567].map(groupDigits)).toEqual(["0", "7", "999", "1.000", "7.290", "1.234.567"]);
    expect(() => groupDigits(1.5)).toThrow(RangeError);
    expect(() => groupDigits(-1)).toThrow(RangeError);
  });
});
