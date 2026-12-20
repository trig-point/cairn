import { useEffect, type ReactNode } from "react";
import type { Preview } from "@storybook/react-vite";
import { configure } from "storybook/test";

import "../src/styles.css";

const storybookPlayFunctionTimeoutMs = 15_000;
// Play functions poll their condition, and this value only bounds a hang.
configure({ asyncUtilTimeout: storybookPlayFunctionTimeoutMs });

type ThemeMode = "light" | "dark";

interface ThemeRootProps {
  children: ReactNode;
  theme: ThemeMode;
}

function normalizeTheme(value: unknown): ThemeMode {
  return value === "light" ? "light" : "dark";
}

function ThemeRoot({ children, theme }: ThemeRootProps): React.JSX.Element {
  useEffect(() => {
    const rootElement = document.documentElement;
    const previousTheme = rootElement.dataset.theme;
    rootElement.dataset.theme = theme;

    return () => {
      if (previousTheme === undefined) {
        delete rootElement.dataset.theme;
        return;
      }
      rootElement.dataset.theme = previousTheme;
    };
  }, [theme]);

  return <div data-theme={theme}>{children}</div>;
}

const preview: Preview = {
  parameters: {
    // The tracked work preview is the operator's entry point, so it sorts first.
    options: { storySort: { order: ["Tracked work", "*"] } },
  },
  globalTypes: {
    theme: {
      description: "Theme for the story root",
      defaultValue: "dark",
      toolbar: {
        dynamicTitle: true,
        icon: "paintbrush",
        items: ["light", "dark"],
        title: "Theme",
      },
    },
  },
  decorators: [
    (Story, context) => {
      const theme = normalizeTheme(context.globals.theme);
      return (
        <ThemeRoot theme={theme}>
          <Story />
        </ThemeRoot>
      );
    },
  ],
};

export default preview;
