import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";

import type { TranscriptItem } from "./chatTypes.ts";
import type { GlossaryClock } from "./glossarySource.ts";
import { splitImageWords } from "./sentImageWords.ts";

/** The wait before the first retry of an image; it doubles up to the longest. */
const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 30_000;
const NOT_AVAILABLE = "Image not available";

type SentImage = NonNullable<Extract<TranscriptItem, { kind: "you" }>["images"]>[number];

/** `unavailable`: asking again cannot help. `offline`: no usable reply this time. */
export type SentImageAnswer =
  | Readonly<{ outcome: "read"; image: Blob }>
  | Readonly<{ outcome: "unavailable" }>
  | Readonly<{ outcome: "offline"; cause: unknown }>;

/** Fetches one image the operator sent. A read never rejects. */
export interface SentImageSource {
  readonly clock: GlossaryClock;
  readonly read: (imageId: string, signal: AbortSignal) => Promise<SentImageAnswer>;
}

/** The app's dialog, opened from the thumbnail, that shows the full-size image. */
export type SentImageViewer = ComponentType<Readonly<{ url: string; label: string; children: ReactElement }>>;

/** Loads the box's image when it enters the screen; the returned function cancels that, even mid-read. */
type Watch = (box: Element, imageId: string, onAnswer: (answer: SentImageAnswer) => void) => () => void;

/** Reads the images of the boxes on the screen, one at a time and from the top down. */
function createSentImageQueue(currentSource: () => SentImageSource): Watch {
  interface Wanted { readonly imageId: string; readonly onAnswer: (answer: SentImageAnswer) => void; retryMs?: number; cancelRetry?: () => void }
  const watched = new Map<Element, Wanted>();
  const waiting = new Set<Wanted>();
  let reading: { readonly wanted: Wanted; readonly abort: AbortController } | null = null;
  // One observer for every box: it reports them in the order they were added, separate observers in any order.
  let observer: IntersectionObserver | undefined;
  const retry = (wanted: Wanted): void => {
    wanted.cancelRetry = currentSource().clock.schedule(wanted.retryMs ?? FIRST_RETRY_MS, () => {
      waiting.add(wanted);
      readNext();
    });
  };
  const readNext = (): void => {
    // Nobody sees a hidden tab, and it can stay open for hours after the sign-in has expired.
    if (document.hidden) {
      for (const wanted of waiting) retry(wanted);
      waiting.clear();
    }
    const [wanted] = waiting;
    if (reading !== null || wanted === undefined) return;
    waiting.delete(wanted);
    const current = { wanted, abort: new AbortController() };
    reading = current;
    void currentSource().read(wanted.imageId, current.abort.signal).then((answer) => {
      if (reading !== current) return;
      reading = null;
      if (answer.outcome === "offline") {
        wanted.retryMs = wanted.retryMs === undefined ? FIRST_RETRY_MS : Math.min(wanted.retryMs * 2, LONGEST_RETRY_MS);
        retry(wanted);
      }
      wanted.onAnswer(answer);
      readNext();
    });
  };
  const withdraw = (wanted: Wanted): void => {
    wanted.cancelRetry?.();
    waiting.delete(wanted);
    if (reading?.wanted !== wanted) return;
    reading.abort.abort();
    reading = null;
  };
  const unwatch = (box: Element): void => {
    const wanted = watched.get(box);
    if (wanted === undefined) return;
    watched.delete(box);
    observer?.unobserve(box);
    withdraw(wanted);
    readNext();
  };
  return (box, imageId, onAnswer) => {
    observer ??= new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        const wanted = watched.get(target);
        if (wanted === undefined) continue;
        withdraw(wanted);
        if (isIntersecting) waiting.add(wanted);
      }
      readNext();
    });
    watched.set(box, { imageId, onAnswer: (answer) => {
      if (answer.outcome !== "offline") unwatch(box);
      onAnswer(answer);
    } });
    observer.observe(box);
    return () => unwatch(box);
  };
}

const SentImagesContext = createContext<Readonly<{ watch: Watch; Viewer: SentImageViewer }> | null>(null);

/** Gives the chat image loading and full-size viewing; without it, messages show only text. */
export function SentImagesProvider({ source, viewer: Viewer, children }: {
  source: SentImageSource;
  viewer: SentImageViewer;
  children: ReactNode;
}): React.JSX.Element {
  const sourceRef = useRef(source);
  useEffect(() => { sourceRef.current = source; }, [source]);
  // One queue for the page's life: a renewed sign-in must not reload the pictures already shown.
  const [watch] = useState(() => createSentImageQueue(() => sourceRef.current));
  const value = useMemo(() => ({ watch, Viewer }), [watch, Viewer]);
  return <SentImagesContext.Provider value={value}>{children}</SentImagesContext.Provider>;
}

type Load = Readonly<{ view: "waiting" | "offline" | "unavailable" } | { view: "read"; url: string }>;

/** One image in a box of fixed size. It owns the object URL, from the image's arrival until the message leaves the page. */
function SentImageBox({ image, label, words, watch, Viewer }: {
  image: SentImage;
  label: string;
  words: string;
  watch: Watch;
  Viewer: SentImageViewer;
}): React.JSX.Element {
  const boxRef = useRef<HTMLLIElement>(null);
  const [load, setLoad] = useState<Load>({ view: "waiting" });
  const [drawn, setDrawn] = useState(false);
  const { id, state } = image;
  useEffect(() => {
    const box = boxRef.current;
    if (box === null || state !== "kept") return undefined;
    let url: string | undefined;
    const unwatch = watch(box, id, (answer) => {
      if (answer.outcome !== "read") {
        setLoad({ view: answer.outcome });
        return;
      }
      url = URL.createObjectURL(answer.image);
      setLoad({ view: "read", url });
    });
    return () => {
      unwatch();
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [id, state, watch]);

  const url = state === "kept" && load.view === "read" ? load.url : undefined;
  const notice = state === "not-kept" ? "Image not kept"
    : state === "gone" || load.view === "unavailable" ? NOT_AVAILABLE
      : load.view === "offline" ? "Trying again" : null;
  return (
    <li className="relative h-32 w-48 max-w-full overflow-hidden border border-border bg-bg-sunk" data-chat-sent-image={id} ref={boxRef}>
      {url !== undefined && drawn ? null : (
        <div className="flex h-full flex-col gap-1 overflow-auto p-1 text-step--1 text-ink-2">
          {notice === null ? null : <span role="status">{notice}</span>}
          {words === "" ? null : <span className="whitespace-pre-wrap break-all">{words}</span>}
        </div>
      )}
      {url === undefined ? null : (
        <Viewer label={label} url={url}>
          <button className={`absolute inset-0 !border-0 !bg-transparent !p-0${drawn ? "" : " invisible"}`} type="button">
            <img
              alt={label}
              className="h-full w-full object-contain"
              onError={() => setLoad({ view: "unavailable" })}
              onLoad={() => setDrawn(true)}
              src={url}
            />
          </button>
        </Viewer>
      )}
    </li>
  );
}

/** A prompt's text and, under it, the images sent with it, in the order sent. */
export function PromptContent({ item }: { item: Extract<TranscriptItem, { kind: "you" }> }): React.JSX.Element {
  const loading = useContext(SentImagesContext);
  const images = loading === null ? [] : item.images ?? [];
  const { text, words } = splitImageWords(item.text, images.length);
  return (
    <>
      {images.length > 0 && text === "" ? null : <p className="m-0 whitespace-pre-wrap break-words text-step-0 text-ink">{text}</p>}
      {loading === null || images.length === 0 ? null : (
        <ul aria-label="Sent images" className="m-0 flex list-none flex-wrap gap-2 p-0">
          {images.map((image, index) => (
            <SentImageBox
              image={image}
              key={image.id}
              label={images.length === 1 ? "Sent image" : `Sent image ${String(index + 1)}`}
              Viewer={loading.Viewer}
              watch={loading.watch}
              words={words[index] as string}
            />
          ))}
        </ul>
      )}
    </>
  );
}
