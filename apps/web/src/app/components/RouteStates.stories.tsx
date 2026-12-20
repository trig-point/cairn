import type { Meta, StoryObj } from "@storybook/react-vite";

import { OpeningLoginState, UnauthenticatedState } from "./RouteStates.tsx";

const meta = {
  title: "App/RouteStates",
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const SignInAgain: Story = {
  render: () => (
    <UnauthenticatedState
      reason="The sidecar refused this sign-in (unauthorized)."
      onSignInAgain={() => undefined}
    />
  ),
};

export const OpeningLogin: Story = {
  render: () => <OpeningLoginState />,
};
