import { useEffect, useState } from "react";
import { PROFILE_PAGE_PATH, PROFILE_REVIEW_API_PATH } from "@cairn/contract";
import { getRouteApi } from "@tanstack/react-router";

const route = getRouteApi(`/_authenticated${PROFILE_PAGE_PATH}/$reviewId`);

type Review = { preview: unknown; confirmation?: string };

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
    void fetch(path, { signal: request.signal, cache: "no-store", redirect: "error" })
      .then(async (response) => {
        if (request.signal.aborted) return;
        if (!response.ok) {
          setProblem(response.status === 403 ? "Operator sign-in required" : "Review unavailable");
          return;
        }
        const data = await response.json() as Review;
        if (!request.signal.aborted) {
          if (data.preview === undefined) setProblem("Review unavailable");
          else setReview(data);
        }
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) {
          console.warn("Profile review unavailable", error);
          setProblem("Review unavailable");
        }
      });
    return () => request.abort();
  }, [path]);

  async function confirm(confirmation: string) {
    setState("sending");
    try {
      const response = await fetch(path, {
        method: "POST", redirect: "error", headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation }),
      });
      const reply = await response.json() as { head?: unknown; error?: string };
      if (response.ok && reply.head !== undefined) {
        setState("confirmed");
      } else {
        setProblem(typeof reply.error === "string" ? reply.error : "Confirmation could not be verified");
        setState("failed");
      }
    } catch (error) {
      console.warn("Profile confirmation result unavailable", error);
      setProblem("Confirmation could not be verified");
      setState("failed");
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
    </main>
  );
}
