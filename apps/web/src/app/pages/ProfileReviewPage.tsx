import { useEffect, useState } from "react";
import { PROFILE_PAGE_PATH, PROFILE_REVIEW_API_PATH } from "@cairn/contract";
import { getRouteApi } from "@tanstack/react-router";

const route = getRouteApi(`/_authenticated${PROFILE_PAGE_PATH}/$reviewId`);

type Review = { preview: unknown; confirmation?: string };
type ProfileReply = Partial<Review> & { head?: unknown; error?: unknown };

const PROFILE_REQUEST_TIMEOUT_MILLISECONDS = 8_000;

class ProfileReviewProblem extends Error {}
class ProfileSignInEnded extends ProfileReviewProblem {}

async function sendReviewRequest(path: string, fallback: string, signal?: AbortSignal, confirmation?: string): Promise<ProfileReply> {
  const timeout = AbortSignal.timeout(PROFILE_REQUEST_TIMEOUT_MILLISECONDS);
  const response = await fetch(path, {
    cache: "no-store", mode: "same-origin", redirect: "manual",
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    ...(confirmation === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmation }),
    }),
  });
  if (response.type === "opaqueredirect" || response.status === 401) {
    throw new ProfileSignInEnded("Your sign-in ended");
  }
  if (response.headers.get("content-type")?.includes("json") !== true) throw new ProfileReviewProblem(fallback);
  const reply = await response.json() as ProfileReply;
  if (!response.ok) throw new ProfileReviewProblem(typeof reply.error === "string" ? reply.error : fallback);
  return reply;
}

export function ProfileReviewPage() {
  const { reviewId } = route.useParams();
  const { digest } = route.useSearch();
  const path = `${PROFILE_REVIEW_API_PATH}/${encodeURIComponent(reviewId)}${digest === undefined ? "" : `?${new URLSearchParams({ digest })}`}`;
  return <ProfileReview key={path} path={path} />;
}

function ProfileReview({ path }: { path: string }) {
  const [review, setReview] = useState<Review>();
  const [problem, setProblem] = useState<string>();
  const [state, setState] = useState<"ready" | "sending" | "confirmed" | "failed">("ready");

  useEffect(() => {
    const request = new AbortController();
    void sendReviewRequest(path, "Review unavailable", request.signal)
      .then((reply) => {
        if (request.signal.aborted) return;
        if (reply.preview === undefined) setProblem("Review unavailable");
        else setReview({ preview: reply.preview, ...(typeof reply.confirmation === "string" ? { confirmation: reply.confirmation } : {}) });
      })
      .catch((error: unknown) => {
        if (request.signal.aborted) return;
        if (!(error instanceof ProfileReviewProblem)) console.warn("Profile review unavailable", error);
        setProblem(error instanceof ProfileReviewProblem ? error.message : "Review unavailable");
      });
    return () => request.abort();
  }, [path]);

  async function confirm(confirmation: string) {
    setState("sending");
    setProblem(undefined);
    try {
      const reply = await sendReviewRequest(path, "Confirmation could not be verified", undefined, confirmation);
      if (reply.head === undefined) throw new ProfileReviewProblem("Confirmation could not be verified");
      setState("confirmed");
    } catch (error) {
      if (!(error instanceof ProfileReviewProblem)) console.warn("Profile confirmation result unavailable", error);
      setProblem(error instanceof ProfileReviewProblem ? error.message : "Confirmation could not be verified");
      setState(error instanceof ProfileSignInEnded ? "ready" : "failed");
    }
  }

  const confirmation = review?.confirmation;
  return (
    <main className="page-shell">
      <h1>Review agent profile</h1>
      {review === undefined && problem === undefined && <p role="status">Loading review</p>}
      {problem !== undefined && <p role="alert">{problem}</p>}
      {review !== undefined && <pre className="overflow-auto whitespace-pre-wrap">{JSON.stringify(review.preview, null, 2)}</pre>}
      {confirmation !== undefined && (state === "ready" || state === "sending") &&
        <button className="bg-accent text-surface" type="button" disabled={state === "sending"} onClick={() => void confirm(confirmation)}>Confirm</button>}
      {state === "confirmed" && <p role="status">Confirmed</p>}
      {state === "failed" && <p role="status">Check the terminal</p>}
    </main>
  );
}
