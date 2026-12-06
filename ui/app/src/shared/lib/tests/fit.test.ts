import { expect, test } from "vitest";
import { fitTextarea, type SizedField, type VerticalScroller } from "../fit";

test("measuring a field puts back the scroll position the measurement clamped", () => {
  const scroller: VerticalScroller = { scrollTop: 900 };
  const node: SizedField = {
    style: { height: "60px" },
    // Reading the height forces layout with the field collapsed, which is
    // when WebKit clamps the scroller.
    get scrollHeight() {
      scroller.scrollTop = 120;
      return 480;
    },
  };
  fitTextarea(node, scroller);
  expect(node.style.height).toBe("480px");
  expect(scroller.scrollTop).toBe(900);
});

test("a field outside any scroller is simply sized", () => {
  const node: SizedField = { style: { height: "" }, scrollHeight: 40 };
  fitTextarea(node, null);
  expect(node.style.height).toBe("40px");
});
