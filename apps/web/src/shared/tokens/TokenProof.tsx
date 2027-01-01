import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { useEffect, useState } from "react";

import { readResolvedTheme } from "../resolvedTheme.ts";

type ThemeMode = "light" | "dark";

type ColorToken = {
  name: string;
  variable: string;
};

type ColorFamily = {
  name: string;
  tokens: readonly ColorToken[];
};

const colorFamilies: readonly ColorFamily[] = [
  {
    name: "Surfaces and ink",
    tokens: [
      { name: "bg", variable: "--color-bg" },
      { name: "bg-sunk", variable: "--color-bg-sunk" },
      { name: "surface", variable: "--color-surface" },
      { name: "border", variable: "--color-border" },
      { name: "border-strong", variable: "--color-border-strong" },
      { name: "ink", variable: "--color-ink" },
      { name: "ink-2", variable: "--color-ink-2" },
      { name: "ink-3", variable: "--color-ink-3" },
    ],
  },
  {
    name: "Interactive",
    tokens: [{ name: "accent", variable: "--color-accent" }],
  },
  {
    name: "Agent trouble",
    tokens: [{ name: "needs-human", variable: "--color-needs-human" }],
  },
  {
    name: "Untrustworthy data",
    tokens: [{ name: "caution", variable: "--color-caution" }],
  },
  {
    name: "Healthy",
    tokens: [{ name: "ok", variable: "--color-ok" }],
  },
  {
    name: "Terminal",
    tokens: [
      { name: "term-bg", variable: "--color-term-bg" },
      { name: "term-fg", variable: "--color-term-fg" },
      { name: "term-dim", variable: "--color-term-dim" },
    ],
  },
];

const typeTokens = [
  { name: "step--1", variable: "--step--1" },
  { name: "step-0", variable: "--step-0" },
  { name: "step-1", variable: "--step-1" },
  { name: "step-2", variable: "--step-2" },
  { name: "step-3", variable: "--step-3" },
] as const;

const spacingTokens = [
  { name: "spacing-1", variable: "--spacing-1" },
  { name: "spacing-2", variable: "--spacing-2" },
  { name: "spacing-3", variable: "--spacing-3" },
  { name: "spacing-4", variable: "--spacing-4" },
  { name: "spacing-5", variable: "--spacing-5" },
  { name: "spacing-6", variable: "--spacing-6" },
] as const;

function getInitialTheme(): ThemeMode {
  return typeof document === "undefined" ? "light" : readResolvedTheme();
}

export function TokenProof(): React.JSX.Element {
  const [themeMode, setThemeMode] = useState<ThemeMode>(getInitialTheme);

  useEffect(() => {
    const rootElement = document.documentElement;
    const previousTheme = rootElement.dataset.theme;
    rootElement.dataset.theme = themeMode;

    return () => {
      if (previousTheme === undefined) {
        delete rootElement.dataset.theme;
        return;
      }
      rootElement.dataset.theme = previousTheme;
    };
  }, [themeMode]);

  const toggleTheme = (): void => {
    setThemeMode((currentTheme) => currentTheme === "dark" ? "light" : "dark");
  };
  const nextTheme = themeMode === "dark" ? "light" : "dark";

  return (
    <main className="token-proof" data-theme={themeMode}>
      <header className="token-proof__header">
        <div>
          <p className="eyebrow">{PRODUCT_NAME} visual layer</p>
          <h1>Settled shell token proof</h1>
          <p className="token-proof__intro">
            Every semantic color, type, spacing, and radius token rendered in the
            active browser theme.
          </p>
        </div>
        <button
          className="token-proof__theme-toggle"
          type="button"
          aria-pressed={themeMode === "dark"}
          onClick={toggleTheme}
        >
          Use {nextTheme} theme
        </button>
      </header>

      <div className="token-proof__grid">
        {colorFamilies.map((colorFamily) => (
          <section className="token-proof__group" key={colorFamily.name}>
            <h2>{colorFamily.name}</h2>
            <div className="token-proof__items">
              {colorFamily.tokens.map((colorToken) => (
                <div className="token-proof__item" key={colorToken.name}>
                  <div
                    className="token-proof__swatch"
                    style={{ backgroundColor: `var(${colorToken.variable})` }}
                    aria-label={colorToken.variable}
                  />
                  <div>
                    <div className="token-proof__label">{colorToken.name}</div>
                    <div className="token-proof__value">{colorToken.variable}</div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}

        <section className="token-proof__group">
          <h2>Type</h2>
          <div className="token-proof__items">
            <div className="token-proof__type-item">
              <span
                className="token-proof__type-sample"
                style={{ fontFamily: "var(--font-sans)" }}
              >
                Inter sample
              </span>
              <div className="token-proof__type-meta">
                <span>font-sans</span>
                <span>--font-sans</span>
              </div>
            </div>
            <div className="token-proof__type-item">
              <span
                className="token-proof__type-sample"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                IBM Plex Mono sample
              </span>
              <div className="token-proof__type-meta">
                <span>font-mono</span>
                <span>--font-mono</span>
              </div>
            </div>
            {typeTokens.map((typeToken) => (
              <div className="token-proof__type-item" key={typeToken.name}>
                <span
                  className="token-proof__type-sample"
                  style={{ fontSize: `var(${typeToken.variable})` }}
                >
                  Aa 123 {PRODUCT_NAME}
                </span>
                <div className="token-proof__type-meta">
                  <span>{typeToken.name}</span>
                  <span>{typeToken.variable}</span>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="token-proof__group">
          <h2>Spacing</h2>
          <div className="token-proof__items">
            {spacingTokens.map((spacingToken) => (
              <div className="token-proof__spacing-item" key={spacingToken.name}>
                <div
                  className="token-proof__spacing-bar"
                  style={{ width: `var(${spacingToken.variable})` }}
                  aria-label={spacingToken.variable}
                />
                <div>
                  <div className="token-proof__label">{spacingToken.name}</div>
                  <div className="token-proof__value">{spacingToken.variable}</div>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="token-proof__group">
          <h2>Radius</h2>
          <div className="token-proof__items">
            <div className="token-proof__item">
              <div className="token-proof__radius-sample" aria-label="--radius" />
              <div>
                <div className="token-proof__label">radius</div>
                <div className="token-proof__value">--radius</div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
