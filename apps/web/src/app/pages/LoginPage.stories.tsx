import type { Meta, StoryObj } from "@storybook/react-vite";
import { PRODUCT_NAME } from "@cairn/contract/config-values";

import { LoginPage } from "./LoginPage.tsx";
import { createLoginStory } from "./storySupport.tsx";

/** The story pins its own origin, so the panel reads as tunnel-served without naming a host. */
function servedOriginAsTunnel(): { hostname: string; origin: string; protocol: string } {
  return {
    hostname: window.location.hostname,
    origin: window.location.origin,
    protocol: window.location.protocol,
  };
}

const meta = {
  title: "Access/LoginPage",
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        story: `Sign in to ${PRODUCT_NAME} with your passphrase.`,
      },
    },
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => createLoginStory(),
};

/** The tunnel panel, which the router-backed story cannot reach from a localhost origin. */
export const TunnelAccess: Story = {
  render: () => {
    const servedLocation = servedOriginAsTunnel();
    return createLoginStory(
      "/login",
      <LoginPage servedLocation={servedLocation} configuredTunnelOrigin={servedLocation.origin} />,
    );
  },
};
