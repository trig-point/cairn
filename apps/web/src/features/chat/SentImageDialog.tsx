import type { ComponentProps } from "react";

import type { SentImageViewer } from "@cairn/chat-view/sentImages";

import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "../../shared/ui/index.ts";

/** Opens a sent image at full size. A plain `<img>`, so the browser's own Save image works on it. */
export function SentImageDialog({ url, label, children }: ComponentProps<SentImageViewer>): React.JSX.Element {
  return (
    <Dialog>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent aria-describedby={undefined} className="w-fit max-w-[calc(100%-2rem)] p-4 pt-12 sm:max-w-[calc(100%-2rem)]">
        <DialogTitle className="sr-only">{label}</DialogTitle>
        <img alt={label} className="max-h-[calc(100dvh-8rem)] max-w-full object-contain" src={url} />
      </DialogContent>
    </Dialog>
  );
}
