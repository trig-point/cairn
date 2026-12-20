import type { Page } from "playwright";

// Layout arithmetic is subpixel; a full pixel of slack keeps clipping assertions
// from tripping on rounding.
export const pixelTolerance = 1;

export type Box = Readonly<{
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}>;

export type NoticeGeometry = Readonly<{
  notice: Box;
  main: Box;
  footer: Box;
  viewportHeight: number;
  mainScrollTop: number;
  mainScrollHeight: number;
}>;

export type RailRowGeometry = Readonly<{
  row: Box;
  container: Box;
  footer: Box;
  viewportHeight: number;
  containerScrollTop: number;
  containerScrollHeight: number;
  rowLabel: string;
}>;

type GeometryEvaluationOptions =
  | Readonly<{ kind: "notice"; noticeText: string }>
  | Readonly<{ kind: "rail"; rowSelector: string; scrollToEnd: boolean }>;

function isBox(value: unknown): value is Box {
  return (
    value !== null
    && typeof value === "object"
    && typeof (value as Box).top === "number"
    && typeof (value as Box).height === "number"
  );
}


function isRailRowGeometry(value: unknown): value is RailRowGeometry {
  return (
    value !== null
    && typeof value === "object"
    && isBox((value as RailRowGeometry).row)
    && isBox((value as RailRowGeometry).container)
    && isBox((value as RailRowGeometry).footer)
  );
}

export function describeBox(box: Box): string {
  return `top=${box.top.toFixed(1)} bottom=${box.bottom.toFixed(1)} left=${box.left.toFixed(1)} right=${box.right.toFixed(1)} height=${box.height.toFixed(1)}`;
}

function boxIsVisible(box: Box): boolean {
  return box.width > 0 && box.height > 0;
}

function verticallyInside(inner: Box, outer: Box): boolean {
  return (
    inner.top >= outer.top - pixelTolerance
    && inner.bottom <= outer.bottom + pixelTolerance
  );
}

function intersects(first: Box, second: Box): boolean {
  return (
    first.left < second.right - pixelTolerance
    && first.right > second.left + pixelTolerance
    && first.top < second.bottom - pixelTolerance
    && first.bottom > second.top + pixelTolerance
  );
}

/**
 * Returns one string for each way the element fails to be fully readable where it renders. A missing
 * or zero-size box is a violation rather than a pass, so an unrendered element cannot go green.
 */
export function containmentViolations(
  target: Box,
  container: Box,
  footer: Box,
  viewportHeight: number,
  label: string,
): string[] {
  const violations: string[] = [];
  if (!boxIsVisible(target)) {
    violations.push(`${label}: the element has a zero-size box, which is not a pass`);
    return violations;
  }
  if (!verticallyInside(target, container)) {
    violations.push(
      `${label}: the element (${describeBox(target)}) falls outside its visible container (${describeBox(container)})`,
    );
  }
  if (target.top < -pixelTolerance || target.bottom > viewportHeight + pixelTolerance) {
    violations.push(
      `${label}: the element (${describeBox(target)}) falls outside the ${String(viewportHeight)}px viewport`,
    );
  }
  if (boxIsVisible(footer) && intersects(target, footer)) {
    violations.push(
      `${label}: the element (${describeBox(target)}) intersects the machine-feeds strip (${describeBox(footer)})`,
    );
  }
  return violations;
}

async function measureGeometry(
  page: Page,
  options: GeometryEvaluationOptions,
): Promise<unknown> {
  return await page.evaluate(async (evaluationOptions) => {
    const toBox = (element: Element): Record<string, number> => {
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      };
    };

    if (evaluationOptions.kind === "notice") {
      const mainElement = document.querySelector("main");
      if (!(mainElement instanceof HTMLElement)) {
        throw new Error("the page rendered no center column");
      }
      const shellRoot = mainElement.parentElement?.parentElement;
      if (!(shellRoot instanceof HTMLElement)) {
        throw new Error("the center column has no shell root");
      }
      const footerElement = shellRoot.querySelector(":scope > footer");
      if (!(footerElement instanceof HTMLElement)) {
        throw new Error("the shell rendered no machine-feeds footer");
      }
      const noticeElement = [...mainElement.querySelectorAll("p")]
        .find((paragraph) => paragraph.textContent?.trim() === evaluationOptions.noticeText);
      if (noticeElement === undefined) {
        throw new Error(`the center column rendered no notice reading: ${evaluationOptions.noticeText}`);
      }
      return {
        notice: toBox(noticeElement),
        main: toBox(mainElement),
        footer: toBox(footerElement),
        viewportHeight: window.innerHeight,
        mainScrollTop: mainElement.scrollTop,
        mainScrollHeight: mainElement.scrollHeight,
      };
    }

    const railElement = document.querySelector(".fleet-rail");
    if (!(railElement instanceof HTMLElement)) {
      throw new Error("the page rendered no fleet rail");
    }
    const containerElement = railElement.parentElement;
    if (!(containerElement instanceof HTMLElement)) {
      throw new Error("the fleet rail has no scroll container");
    }
    const mainElement = document.querySelector("main");
    const shellRoot = mainElement?.parentElement?.parentElement;
    if (!(shellRoot instanceof HTMLElement)) {
      throw new Error("the page has no shell root");
    }
    const footerElement = shellRoot.querySelector(":scope > footer");
    if (!(footerElement instanceof HTMLElement)) {
      throw new Error("the shell rendered no machine-feeds footer");
    }
    if (evaluationOptions.scrollToEnd) {
      containerElement.scrollTop = containerElement.scrollHeight;
      await new Promise((settle) => requestAnimationFrame(() => settle(undefined)));
    }
    const rowElement = evaluationOptions.rowSelector === "last"
      ? [...railElement.querySelectorAll(".fleet-rail__lane-row")].at(-1)
      : railElement.querySelector(evaluationOptions.rowSelector);
    if (!(rowElement instanceof HTMLElement)) {
      throw new Error(`the fleet rail rendered no row for ${evaluationOptions.rowSelector}`);
    }
    return {
      row: toBox(rowElement),
      container: toBox(containerElement),
      footer: toBox(footerElement),
      viewportHeight: window.innerHeight,
      containerScrollTop: containerElement.scrollTop,
      containerScrollHeight: containerElement.scrollHeight,
      rowLabel: rowElement.textContent?.trim().slice(0, 60) ?? "",
    };
  }, options);
}

/**
 * Setting `rowSelector` to "last" measures the final lane row; any other value is treated as a CSS selector
 * inside the rail. `scrollToEnd` is the only place a measurement can move a scroll container.
 */
export async function readRailRowGeometry(
  page: Page,
  rowSelector: string,
  scrollToEnd: boolean,
): Promise<RailRowGeometry> {
  const measurement = await measureGeometry(page, {
    kind: "rail",
    rowSelector,
    scrollToEnd,
  });
  if (!isRailRowGeometry(measurement)) {
    throw new Error("the rail measurement did not come back as geometry");
  }
  return measurement;
}
