import type { Meta, StoryObj } from "@storybook/react-vite";

import { Tabs, TabsContent, TabsList, TabsTrigger, Tooltip, TooltipContent, TooltipTrigger } from "./index.ts";

/** The shared shadcn components on an ordinary app page, outside the corpus theme. */
function SharedUiOutsideCorpus(): React.JSX.Element {
  return (
    <main className="flex min-h-screen flex-col gap-8 bg-bg p-8 text-ink">
      <Tooltip open>
        <TooltipTrigger className="self-start">Agent name</TooltipTrigger>
        <TooltipContent side="right">invoice-retry on orbit</TooltipContent>
      </Tooltip>
      <Tabs defaultValue="chat" className="w-80">
        <TabsList>
          <TabsTrigger value="chat">Chat</TabsTrigger>
          <TabsTrigger value="terminal">Terminal</TabsTrigger>
        </TabsList>
        <TabsContent value="chat">The chat view.</TabsContent>
        <TabsContent value="terminal">The terminal view.</TabsContent>
      </Tabs>
    </main>
  );
}

const meta = {
  title: "Shared/UI",
  component: SharedUiOutsideCorpus,
} satisfies Meta<typeof SharedUiOutsideCorpus>;

export default meta;

type Story = StoryObj<typeof meta>;

export const OutsideCorpus: Story = {};
